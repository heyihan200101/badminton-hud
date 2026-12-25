#!/usr/bin/env python3
"""
Badminton HUD - offline player tracker for NVIDIA GPUs (CUDA).

Reads a video sequentially, detects people with a YOLOX model (ONNX Runtime, CUDA),
keeps only people on the calibrated court and tracks P1..P4 with a court-space tracker
that also compares clothing colours (so IDs survive players crossing each other).

Input : the video + a project file saved from the web editor ("Save project"),
        which holds the court calibration.
Output: the same project file with the player keyframes filled in. Load it in the
        editor with "Load project".

  python track_players.py VIDEO PROJECT.json --quality extreme
"""

from __future__ import annotations

import argparse
import json
import math
import queue
import sys
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

try:
    import onnxruntime as ort
except ImportError:  # pragma: no cover
    sys.exit("onnxruntime is not installed. Run setup.bat (or: pip install -r requirements.txt)")

HERE = Path(__file__).resolve().parent
MODEL_DIRS = [HERE / "models", HERE.parent / "public" / "models"]
MODEL_URL = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/{}.onnx"

# ---------------------------------------------------------------- court geometry
COURT_W, COURT_L = 6.1, 13.4
NET_Y = COURT_L / 2
SHORT_SVC = 1.98
PRESET_PTS = {
    "full": [(0, 0), (COURT_W, 0), (COURT_W, COURT_L), (0, COURT_L)],
    "halfA": [(0, 0), (COURT_W, 0), (COURT_W, NET_Y), (0, NET_Y)],
    "halfB": [(0, NET_Y), (COURT_W, NET_Y), (COURT_W, COURT_L), (0, COURT_L)],
    "service": [(0, NET_Y - SHORT_SVC), (COURT_W, NET_Y - SHORT_SVC), (COURT_W, NET_Y + SHORT_SVC), (0, NET_Y + SHORT_SVC)],
}

# ---------------------------------------------------------------- quality presets
#   passes: "roi"   = the whole court region in one 640x640 pass
#           "split" = court region cut into 1-3 overlapping columns
#           "grid"  = 2 rows of tiles (far, small players get ~2x more pixels)
#           "flip"  = horizontally mirrored "split" passes (test-time augmentation)
QUALITY = {
    "fast": {"model": "yolox_s", "stride": 2, "passes": ["roi"], "min_score": 0.35},
    "accurate": {"model": "yolox_l", "stride": 1, "passes": ["split"], "min_score": 0.30},
    "extreme": {"model": "yolox_x", "stride": 1, "passes": ["roi", "split", "grid", "flip"], "min_score": 0.25},
}

APPEARANCE_WEIGHT = 2.0  # metres of position cost that a completely different outfit is worth
MISS_COST = 4.0


# ---------------------------------------------------------------- model / inference
def find_model(name: str) -> Path:
    for d in MODEL_DIRS:
        p = d / f"{name}.onnx"
        if p.exists():
            return p
    dst = MODEL_DIRS[0] / f"{name}.onnx"
    dst.parent.mkdir(parents=True, exist_ok=True)
    url = MODEL_URL.format(name)
    print(f"Downloading {name}.onnx (first run only) ...", flush=True)
    tmp = dst.with_suffix(".part")

    def hook(blocks, bs, total):
        if total > 0:
            print(f"\r  {min(100, blocks * bs * 100 // total):3d}%", end="", flush=True)

    urllib.request.urlretrieve(url, tmp, hook)
    tmp.rename(dst)
    print()
    return dst


def make_session(model: Path, device: str) -> ort.InferenceSession:
    avail = ort.get_available_providers()
    if device in ("cuda", "trt") and hasattr(ort, "preload_dlls"):
        try:  # loads CUDA/cuDNN installed as pip packages (onnxruntime-gpu[cuda,cudnn])
            ort.preload_dlls()
        except Exception as e:  # noqa: BLE001
            print("note: preload_dlls failed:", e)
    if device == "trt":
        cache = HERE / "models" / "trt_cache"
        cache.mkdir(parents=True, exist_ok=True)
        providers = [
            ("TensorrtExecutionProvider", {"trt_fp16_enable": True, "trt_engine_cache_enable": True, "trt_engine_cache_path": str(cache)}),
            "CUDAExecutionProvider",
            "CPUExecutionProvider",
        ]
    elif device == "cuda":
        providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    else:
        providers = ["CPUExecutionProvider"]
    providers = [p for p in providers if (p[0] if isinstance(p, tuple) else p) in avail]
    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(str(model), sess_options=so, providers=providers)
    used = sess.get_providers()[0]
    print(f"Model {model.name} on {used}")
    if device in ("cuda", "trt") and used == "CPUExecutionProvider":
        print(
            "WARNING: CUDA is not active, running on CPU (slow).\n"
            "  Check: NVIDIA driver up to date, and `pip install onnxruntime-gpu[cuda,cudnn]`\n"
            "  (do not also have the plain `onnxruntime` package installed).",
            flush=True,
        )
    return sess


class Yolox:
    """YOLOX ONNX (Megvii 0.1.1rc0 exports): BGR 0-255 input, letterboxed top-left, pad 114."""

    def __init__(self, sess: ort.InferenceSession):
        self.sess = sess
        self.inp = sess.get_inputs()[0].name
        self.size = int(sess.get_inputs()[0].shape[2])
        grids, strides = [], []
        for s in (8, 16, 32):
            h = w = self.size // s
            yv, xv = np.meshgrid(np.arange(h), np.arange(w), indexing="ij")
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((h * w, 1), s))
        self.grid = np.concatenate(grids).astype(np.float32)
        self.stride = np.concatenate(strides).astype(np.float32)

    def detect(self, img: np.ndarray, min_score: float) -> np.ndarray:
        """Returns Nx5 [x, y, w, h, score] person boxes in img coordinates."""
        S = self.size
        r = min(S / img.shape[0], S / img.shape[1])
        rs = cv2.resize(img, (max(1, int(img.shape[1] * r)), max(1, int(img.shape[0] * r))), interpolation=cv2.INTER_LINEAR)
        pad = np.full((S, S, 3), 114, np.uint8)
        pad[: rs.shape[0], : rs.shape[1]] = rs
        x = np.ascontiguousarray(pad.transpose(2, 0, 1)[None], dtype=np.float32)
        out = self.sess.run(None, {self.inp: x})[0][0]
        score = out[:, 4] * out[:, 5]  # objectness * P(person)
        keep = score > min_score
        if not keep.any():
            return np.zeros((0, 5), np.float32)
        o = out[keep]
        xy = (o[:, :2] + self.grid[keep]) * self.stride[keep]
        wh = np.exp(o[:, 2:4]) * self.stride[keep]
        boxes = np.concatenate([xy - wh / 2, wh], 1) / r
        return np.concatenate([boxes, score[keep, None]], 1)


def nms(dets: np.ndarray, iou: float = 0.5) -> np.ndarray:
    if len(dets) == 0:
        return dets
    idx = cv2.dnn.NMSBoxes(dets[:, :4].tolist(), dets[:, 4].tolist(), 0.0, iou)
    idx = np.array(idx).reshape(-1)
    kept = dets[idx]
    # drop boxes mostly contained in a bigger one (people cut at tile borders)
    order = np.argsort(-(kept[:, 2] * kept[:, 3]))
    kept = kept[order]
    out: list[np.ndarray] = []
    for d in kept:
        ok = True
        for k in out:
            ix = max(0, min(d[0] + d[2], k[0] + k[2]) - max(d[0], k[0]))
            iy = max(0, min(d[1] + d[3], k[1] + k[3]) - max(d[1], k[1]))
            if ix * iy > 0.6 * min(d[2] * d[3], k[2] * k[3]):
                ok = False
                break
        if ok:
            out.append(d)
    return np.array(out, np.float32).reshape(-1, 5)


# ---------------------------------------------------------------- calibration helpers
class Calib:
    def __init__(self, preset: str, img_pts):
        src = np.array(PRESET_PTS[preset], np.float32)
        dst = np.array([[p["x"], p["y"]] for p in img_pts], np.float32)
        self.H = cv2.getPerspectiveTransform(src, dst)  # court -> image
        self.Hinv = np.linalg.inv(self.H)

    @staticmethod
    def _apply(H, pts):
        pts = np.asarray(pts, np.float64).reshape(-1, 2)
        p = np.c_[pts, np.ones(len(pts))] @ H.T
        return p[:, :2] / p[:, 2:3]

    def to_court(self, pts):
        return self._apply(self.Hinv, pts)

    def to_img(self, pts):
        return self._apply(self.H, pts)

    def px_per_m(self, c):
        best = 0.0
        for deg in range(0, 180, 15):
            a = math.radians(deg)
            d = np.array([math.cos(a), math.sin(a)]) * 0.5
            p = self.to_img([np.array(c) - d, np.array(c) + d])
            best = max(best, abs(p[1, 0] - p[0, 0]))
        return best

    def roi(self, W, H, margin):
        corners = [(-margin, -margin), (COURT_W + margin, -margin), (COURT_W + margin, COURT_L + margin), (-margin, COURT_L + margin)]
        pts = []
        for c in corners:
            # points behind the camera have w <= 0: fall back to the whole frame
            w = self.H[2] @ np.array([c[0], c[1], 1.0])
            if w <= 0:
                return (0, 0, W, H)
            p = self.to_img([c])[0]
            pts.append(p)
            pts.append(p - [0, self.px_per_m(c) * 2.3])
        pts = np.array(pts)
        x0, y0 = np.clip(pts.min(0), 0, [W, H])
        x1, y1 = np.clip(pts.max(0), 0, [W, H])
        if x1 - x0 < 32 or y1 - y0 < 32:
            return (0, 0, W, H)
        return (int(x0), int(y0), int(x1), int(y1))


def make_tiles(roi, passes):
    x0, y0, x1, y1 = roi
    w, h = x1 - x0, y1 - y0
    tiles = []  # (x0, y0, x1, y1, flip)
    if "roi" in passes:
        tiles.append((x0, y0, x1, y1, False))

    def columns(n, ty0, ty1, flip):
        ov = 0.22
        tw = w / (n - (n - 1) * ov)
        for i in range(n):
            a = x0 + i * tw * (1 - ov)
            tiles.append((int(a), int(ty0), int(min(x1, a + tw)), int(ty1), flip))

    if "split" in passes or "flip" in passes:
        aspect = w / h
        n = 3 if aspect > 2.4 else 2 if aspect > 1.3 else 1
        if "split" in passes:
            columns(n, y0, y1, False)
        if "flip" in passes:
            columns(n, y0, y1, True)
    if "grid" in passes:
        rh = h * 0.6  # two rows with 20% overlap
        for ty0 in (y0, y1 - rh):
            n = max(2, round(w / (rh * 1.25)))
            columns(n, ty0, ty0 + rh, False)
    return tiles


def detect_frame(model: Yolox, frame, tiles, min_score):
    allb = []
    for (tx0, ty0, tx1, ty1, flip) in tiles:
        crop = frame[ty0:ty1, tx0:tx1]
        if crop.size == 0:
            continue
        if flip:
            crop = crop[:, ::-1]
        d = model.detect(crop, min_score)
        if len(d):
            if flip:
                d[:, 0] = crop.shape[1] - d[:, 0] - d[:, 2]
            d[:, 0] += tx0
            d[:, 1] += ty0
            allb.append(d)
    if not allb:
        return np.zeros((0, 5), np.float32)
    return nms(np.concatenate(allb), 0.55)


# ---------------------------------------------------------------- appearance
def outfit_hist(frame, box):
    """Normalised HSV histogram of the torso (shirt) area: identifies players by clothing colour."""
    x, y, w, h = box
    H, W = frame.shape[:2]
    a, b = int(max(0, x + 0.25 * w)), int(min(W, x + 0.75 * w))
    c, d = int(max(0, y + 0.15 * h)), int(min(H, y + 0.55 * h))
    if b - a < 3 or d - c < 3:
        return None
    hsv = cv2.cvtColor(frame[c:d, a:b], cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1, 2], None, [16, 4, 4], [0, 180, 0, 256, 0, 256]).ravel()
    s = hist.sum()
    return hist / s if s > 0 else None


def similarity(a, b):
    if a is None or b is None:
        return 0.5
    return float(np.sum(np.sqrt(a * b)))  # Bhattacharyya coefficient, 1 = identical


# ---------------------------------------------------------------- tracker
@dataclass
class Cand:
    court: np.ndarray
    feet: tuple
    h: float
    score: float
    hist: np.ndarray | None
    box: tuple


@dataclass
class Slot:
    pos: np.ndarray | None = None
    vel: np.ndarray = field(default_factory=lambda: np.zeros(2))
    last_f: float = -math.inf
    hist: np.ndarray | None = None
    feet: np.ndarray | None = None  # last feet position in image px
    hpx: float = 0.0  # last body height in px


class CourtTracker:
    def __init__(self, n, fps, seeds):
        self.fps = fps
        self.slots = [Slot(pos=None if s is None else np.array(s, float)) for s in seeds] + [Slot() for _ in range(n - len(seeds))]

    def dist(self, s: Slot, c: Cand, f):
        """Movement in metres. Floor distance alone explodes for far players when they jump
        (feet in the air project far behind them), so also measure the image distance in units
        of the player's own body height and use the smaller of the two."""
        dt = min(2.0, (f - s.last_f) / self.fps) if math.isfinite(s.last_f) else 2.0
        pred = s.pos + s.vel * dt * 0.5
        d = float(np.hypot(*(c.court - pred)))
        if s.feet is not None and s.hpx > 10:
            d = min(d, float(np.hypot(c.feet[0] - s.feet[0], c.feet[1] - s.feet[1])) / s.hpx * 1.75)
        return d, dt

    def cost(self, s: Slot, c: Cand, f):
        if s.pos is None:
            return math.inf
        d, dt = self.dist(s, c, f)
        if d > 1.2 + 6 * dt:
            return math.inf
        return d + APPEARANCE_WEIGHT * (1 - similarity(s.hist, c.hist))

    def update(self, f, cands: list[Cand]):
        n = len(self.slots)
        result = [-1] * n
        live = [i for i, s in enumerate(self.slots) if s.pos is not None]
        costs = {(si, ci): self.cost(self.slots[si], cands[ci], f) for si in live for ci in range(len(cands))}
        best = [math.inf, []]

        def rec(k, acc, used, cur):
            if acc >= best[0]:
                return
            if k == len(live):
                best[0], best[1] = acc, cur[:]
                return
            cur.append(-1)
            rec(k + 1, acc + MISS_COST, used, cur)
            cur.pop()
            for ci in range(len(cands)):
                c = costs[(live[k], ci)]
                if ci in used or not math.isfinite(c):
                    continue
                used.add(ci)
                cur.append(ci)
                rec(k + 1, acc + c, used, cur)
                cur.pop()
                used.discard(ci)

        rec(0, 0.0, set(), [])
        for k, si in enumerate(live):
            result[si] = best[1][k] if k < len(best[1]) else -1

        # empty or long-lost slots pick up unused people: same side of the net, similar outfit, close by
        taken = {c for c in result if c >= 0}
        empty = [i for i, s in enumerate(self.slots) if s.pos is None]
        free = [ci for ci in range(len(cands)) if ci not in taken]
        if empty and len(empty) == n and free:
            # very first frame with nobody seeded: number players far side first, left to right
            free.sort(key=lambda ci: (cands[ci].court[1] > NET_Y, cands[ci].court[0]))
        for si, s in enumerate(self.slots):
            if result[si] >= 0:
                continue
            lost = (f - s.last_f) > self.fps * 1.0
            pick, pick_cost = -1, math.inf
            for ci in free:
                if ci in taken:
                    continue
                c = cands[ci]
                if s.pos is not None:
                    # rescue: a nearby unclaimed person on the same side with a similar outfit
                    d, dt = self.dist(s, c, f)
                    if not lost and d > 2.5 + 8 * dt:
                        continue
                    same = (s.pos[1] - NET_Y) * (c.court[1] - NET_Y) >= 0
                    cost = (0 if same else 10) + 0.5 * d + 2 * APPEARANCE_WEIGHT * (1 - similarity(s.hist, c.hist))
                else:
                    cost = free.index(ci) if len(empty) == n else -c.score
                if cost < pick_cost:
                    pick, pick_cost = ci, cost
            if pick >= 0:
                result[si] = pick
                taken.add(pick)

        for si, ci in enumerate(result):
            if ci < 0:
                continue
            s, c = self.slots[si], cands[ci]
            if s.pos is not None and math.isfinite(s.last_f):
                dt = max(1e-3, (f - s.last_f) / self.fps)
                s.vel = s.vel * 0.6 + ((c.court - s.pos) / dt) * 0.4
            s.pos = c.court.copy()
            s.last_f = f
            s.feet = np.array(c.feet, float)
            s.hpx = c.h
            # learn the outfit only from clean, unoccluded views
            if c.hist is not None and not any(iou(c.box, o.box) > 0.2 for j, o in enumerate(cands) if j != ci):
                s.hist = c.hist.copy() if s.hist is None else 0.9 * s.hist + 0.1 * c.hist
        return result


def iou(a, b):
    ix = max(0, min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]))
    inter = ix * iy
    return inter / (a[2] * a[3] + b[2] * b[3] - inter + 1e-9)


# ---------------------------------------------------------------- project helpers
def sample_player(keys, f):
    prev = None
    for k in keys:
        if k["f"] <= f:
            prev = k
        else:
            nxt = k
            break
    else:
        nxt = None
    if prev is None or prev.get("hidden"):
        return None
    if nxt is None or nxt.get("hidden") or nxt["f"] == prev["f"]:
        return prev["x"], prev["y"]
    t = (f - prev["f"]) / (nxt["f"] - prev["f"])
    return prev["x"] + (nxt["x"] - prev["x"]) * t, prev["y"] + (nxt["y"] - prev["y"]) * t


def frame_of(t_sec, fps):
    return max(0, round(t_sec * fps - 0.25))


# ---------------------------------------------------------------- video reader (background thread)
def reader(path, start_s, end_s, fps, stride, q: queue.Queue, stop: threading.Event):
    cap = cv2.VideoCapture(str(path))
    if start_s > 0:
        cap.set(cv2.CAP_PROP_POS_MSEC, start_s * 1000)
    next_f = None
    try:
        while not stop.is_set():
            if not cap.grab():
                break
            t = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
            if t < start_s - 1e-3:
                continue
            if end_s is not None and t > end_s:
                break
            f = frame_of(t, fps)
            if next_f is not None and f < next_f:
                continue
            ok, frame = cap.retrieve()
            if not ok:
                break
            next_f = f + stride
            q.put((f, t, frame))
    finally:
        cap.release()
        q.put(None)


COLORS = [(20, 255, 57), (255, 229, 0), (242, 61, 255), (32, 176, 255)]  # BGR of P1..P4


def main():
    ap = argparse.ArgumentParser(description="Track badminton players on an NVIDIA GPU and write keyframes into a Badminton HUD project.")
    ap.add_argument("video")
    ap.add_argument("project", help="project .json saved from the editor (must contain the court calibration)")
    ap.add_argument("--quality", choices=QUALITY, default="accurate", help="fast | accurate | extreme (default accurate)")
    ap.add_argument("--device", choices=["cuda", "trt", "cpu"], default="cuda", help="cuda (default), trt = TensorRT fp16, cpu")
    ap.add_argument("--model", help="override the model, e.g. yolox_m")
    ap.add_argument("--stride", type=int, help="process every Nth frame (default from quality)")
    ap.add_argument("--start", type=float, default=0, help="start time in seconds")
    ap.add_argument("--end", type=float, help="end time in seconds")
    ap.add_argument("--margin", type=float, default=1.2, help="metres around the court in which people count as players")
    ap.add_argument("--min-score", type=float, help="detection confidence threshold")
    ap.add_argument("--out", help="output project file (default: <project>_tracked.json)")
    ap.add_argument("--debug-video", help="also write an .mp4 with boxes and IDs, to check the result")
    a = ap.parse_args()

    q_cfg = dict(QUALITY[a.quality])
    model_name = a.model or q_cfg["model"]
    stride = a.stride or q_cfg["stride"]
    min_score = a.min_score if a.min_score is not None else q_cfg["min_score"]

    project = json.loads(Path(a.project).read_text(encoding="utf-8"))
    if len(project.get("calibPts", [])) != 4:
        sys.exit("The project has no court calibration. Calibrate the court in the editor, then Save project.")
    fps = float(project.get("fps", 30))
    n_players = int(project.get("numPlayers", 4))
    calib = Calib(project.get("preset", "full"), project["calibPts"])

    cap = cv2.VideoCapture(a.video)
    if not cap.isOpened():
        sys.exit(f"Cannot open video: {a.video}")
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    duration = cap.get(cv2.CAP_PROP_FRAME_COUNT) / max(1e-6, cap.get(cv2.CAP_PROP_FPS))
    cap.release()
    end_s = a.end if a.end is not None else duration
    xs = [p["x"] for p in project["calibPts"]]
    ys = [p["y"] for p in project["calibPts"]]
    if max(xs) > W * 1.6 or max(ys) > H * 1.6:
        print(f"WARNING: calibration points look larger than the video ({W}x{H}). Is this the right project file?")

    sess = make_session(find_model(model_name), a.device)
    model = Yolox(sess)
    roi = calib.roi(W, H, a.margin)
    tiles = make_tiles(roi, q_cfg["passes"])
    print(f"Video {W}x{H}, {a.start:.1f}-{end_s:.1f}s, project fps {fps}, every {stride} frame(s), "
          f"quality {a.quality}: {model_name}, {len(tiles)} pass(es)/frame, court region {roi}")

    start_f = frame_of(a.start, fps)
    seeds = []
    for pl in project["players"][:n_players]:
        s = sample_player(sorted(pl.get("keys", []), key=lambda k: k["f"]), start_f)
        seeds.append(None if s is None else calib.to_court([s])[0])
    tracker = CourtTracker(n_players, fps, seeds)
    out_keys = [[] for _ in range(n_players)]
    last_seen = [-math.inf] * n_players

    q: queue.Queue = queue.Queue(maxsize=8)
    stop = threading.Event()
    th = threading.Thread(target=reader, args=(a.video, a.start, end_s, fps, stride, q, stop), daemon=True)
    th.start()

    writer = None
    if a.debug_video:
        writer = cv2.VideoWriter(a.debug_video, cv2.VideoWriter_fourcc(*"mp4v"), fps / stride, (W, H))

    t0 = time.time()
    last_print = 0.0
    done = 0
    first_f = last_f = None
    total_est = max(1, int((end_s - a.start) * fps / stride))
    try:
        while True:
            item = q.get()
            if item is None:
                break
            f, t, frame = item
            first_f = f if first_f is None else first_f
            last_f = f
            dets = detect_frame(model, frame, tiles, min_score)
            cands = []
            for x, y, w, h, sc in dets:
                feet = (x + w / 2, y + h)
                c = calib.to_court([feet])[0]
                m = a.margin
                if not (-m < c[0] < COURT_W + m and -m < c[1] < COURT_L + m):
                    continue
                cands.append(Cand(court=c, feet=feet, h=float(h), score=float(sc), hist=outfit_hist(frame, (x, y, w, h)), box=(x, y, w, h)))
            assign = tracker.update(f, cands)
            for si, ci in enumerate(assign):
                if ci < 0:
                    if math.isfinite(last_seen[si]) and f - last_seen[si] > fps and not (out_keys[si] and out_keys[si][-1].get("hidden")):
                        out_keys[si].append({"f": int(last_seen[si] + stride), "x": 0, "y": 0, "hidden": True})
                    continue
                c = cands[ci]
                out_keys[si].append({"f": int(f), "x": round(float(c.feet[0]), 1), "y": round(float(c.feet[1]), 1), "h": round(float(c.h), 1)})
                last_seen[si] = f
            if writer is not None:
                vis = frame.copy()
                cv2.rectangle(vis, roi[:2], roi[2:], (255, 229, 0), 1)
                for c in cands:
                    x, y, w, h = map(int, c.box)
                    cv2.rectangle(vis, (x, y), (x + w, y + h), (200, 200, 200), 1)
                for si, ci in enumerate(assign):
                    if ci >= 0:
                        x, y, w, h = map(int, cands[ci].box)
                        cv2.rectangle(vis, (x, y), (x + w, y + h), COLORS[si % 4], 3)
                        cv2.putText(vis, f"P{si + 1}", (x, y - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.9, COLORS[si % 4], 2)
                writer.write(vis)
            done += 1
            now = time.time()
            if now - last_print > 2:
                rate = done / (now - t0)
                eta = (total_est - done) / max(rate, 1e-6)
                print(f"\r  t={t:7.1f}s  frame {f}  {done}/{total_est}  {rate:5.1f} frames/s  ETA {eta / 60:5.1f} min   ", end="", flush=True)
                last_print = now
    except KeyboardInterrupt:
        print("\nStopped by user - saving what was tracked so far.")
    finally:
        stop.set()
        if writer is not None:
            writer.release()
    elapsed = time.time() - t0
    print(f"\nProcessed {done} frames in {elapsed:.1f}s ({done / max(elapsed, 1e-6):.1f} frames/s)")

    if first_f is not None:
        for i in range(n_players):
            pl = project["players"][i]
            keep = [k for k in pl.get("keys", []) if k["f"] < first_f or k["f"] > last_f]
            pl["keys"] = sorted(keep + out_keys[i], key=lambda k: k["f"])
            print(f"  P{i + 1}: {len(out_keys[i])} keyframes")
    out = Path(a.out) if a.out else Path(a.project).with_name(Path(a.project).stem + "_tracked.json")
    out.write_text(json.dumps(project), encoding="utf-8")
    print(f"Saved {out}  ->  open the editor, load the video, then 'Load project' with this file.")


if __name__ == "__main__":
    main()
