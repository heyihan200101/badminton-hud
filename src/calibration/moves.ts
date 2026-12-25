import type { CameraView, CourtFix, PresetId, Project, Pt } from '../types';
import { buildCalib, type Calib } from './calib';
import { applyH, invert3, solveHomography, type Mat3 } from './homography';

/**
 * The court calibration over time. The user sets the four court points once; when the camera moves later (somebody
 * knocks it, the stand gives way), project.camera tells how the floor lies in the picture from then on (found by
 * scan.ts / align.ts).
 *
 * What the user sees are places: the camera stands somewhere, moves visibly, stands somewhere else. A place can have
 * many views, because small changes are corrected without a word. A correction by hand belongs to a whole place.
 */
export interface Court {
  /** calibration in the picture where the court points were set; null = not calibrated */
  base: Calib | null;
  moved: boolean;
  /** calibration for the picture of frame f; the same object for all frames of one camera view */
  at: (f: number) => Calib | null;
  /** the court points as they lie in the picture of frame f */
  ptsAt: (f: number) => Pt[];
  /** number of the camera view that frame f belongs to, -1 = between two of them */
  viewAt: (f: number) => number;
  /** picture of frame f -> picture where the court points were set (exact for points on the floor), and back */
  toBase: (f: number, p: Pt) => Pt;
  fromBase: (f: number, p: Pt) => Pt;
  /** the moves that the user can see */
  moves: CameraMove[];
  /** number of the place where the camera stands in frame f, -1 = it is just moving */
  placeAt: (f: number) => number;
  /** the user corrected the court points in the place of frame f */
  fixedAt: (f: number) => boolean;
}

/** A camera move as the user sees it: a slow one passes through many views. */
export interface CameraMove {
  /** last frame before it */
  a: number;
  /** first frame in which the picture has practically arrived */
  f: number;
  /** from here on the picture could not be matched any more */
  lost: boolean;
  /** matched again after that, and still where it was before: nothing to tell the user */
  back: boolean;
}

/** changes with less time than this (seconds) between them belong to one move */
const STAY_S = 1.5;
/** court points that shift by less than this are corrected without a word (px in a picture 1920 wide) */
const MOVE_PX = 8;
/** this close to where the court points end up the move is practically over */
const ARRIVED_PX = 3;

const SAME: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
/** between two views the picture slides: these points of it move in straight lines */
const FRAME: Pt[] = [
  { x: 0, y: 0 },
  { x: 1920, y: 0 },
  { x: 1920, y: 1080 },
  { x: 0, y: 1080 },
];

const mul = (a: Mat3, b: Mat3): Mat3 => {
  const m = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c]));
  return m.map((v) => v / m[8]);
};

/** the last view that begins at or before frame f */
function lastView(views: CameraView[], f: number): number {
  let i = 0;
  let hi = views.length - 1;
  while (i < hi) {
    const mid = (i + hi + 1) >> 1;
    if (views[mid].a <= f) i = mid;
    else hi = mid - 1;
  }
  return i;
}

/** How the picture lies in frame f, as found: the same object for all frames of a view. */
function track(views: CameraView[]): (f: number) => Mat3 {
  const between = new Map<number, Mat3>();
  return (f) => {
    const i = lastView(views, f);
    if (f <= views[i].b || i === views.length - 1) return views[i].H;
    let H = between.get(f);
    if (!H) {
      const k = (f - views[i].b) / (views[i + 1].a - views[i].b);
      const to = FRAME.map((q) => {
        const u = applyH(views[i].H, q);
        const v = applyH(views[i + 1].H, q);
        return { x: u.x + (v.x - u.x) * k, y: u.y + (v.y - u.y) * k };
      });
      H = solveHomography(FRAME, to) ?? views[i].H;
      between.set(f, H);
    }
    return H;
  };
}

function findMoves(views: CameraView[], pts: Pt[], fps: number, width: number): CameraMove[] {
  const out: CameraMove[] = [];
  if (pts.length < 4) return out;
  const poseAt = track(views);
  const shift = (A: Mat3, B: Mat3) =>
    (Math.max(
      ...pts.map((p) => {
        const u = applyH(A, p);
        const v = applyH(B, p);
        return Math.hypot(u.x - v.x, u.y - v.y);
      }),
    ) *
      1920) /
    width;
  /** where the camera stands, and since when */
  let here = views[0];
  for (let i = 1; i < views.length; i++) {
    const before = views[i - 1];
    // up to the view where it stays
    while (i + 1 < views.length && !views[i].lost && views[i].b - views[i].a < STAY_S * fps) i++;
    const now = views[i];
    if (now.lost) {
      if (!before.lost) out.push({ a: before.b, f: now.a, lost: true, back: false });
    } else {
      const far = shift(before.H, now.H) > MOVE_PX;
      if (far || before.lost) {
        let f = now.a;
        while (!before.lost && f - 1 > before.b && shift(poseAt(f - 1), now.H) <= ARRIVED_PX) f--;
        out.push({ a: before.b, f, lost: false, back: !far && shift(here.H, now.H) <= MOVE_PX });
      }
      here = now;
    }
  }
  return out;
}

interface More {
  fps: number;
  /** of the picture */
  width: number;
  /** frame that the court points belong to */
  calibF: number;
  fixes: CourtFix[];
}

export function courtTrack(preset: PresetId, pts: Pt[], views: CameraView[], { fps, width, calibF, fixes }: More): Court {
  const base = buildCalib(preset, pts);
  if (!views.length)
    return { base, moved: false, at: () => base, ptsAt: () => pts, viewAt: () => 0, toBase: (_, p) => p, fromBase: (_, p) => p, moves: [], placeAt: () => 0, fixedAt: () => false };

  const found = track(views);
  const moves = findMoves(views, pts, fps, width);
  const placeAt = (f: number) => {
    let i = 0;
    while (i < moves.length && moves[i].f <= f) i++;
    return i < moves.length && f > moves[i].a ? -1 : i;
  };

  // corrections by hand: how far the court points lie beside the found ones, one value per place
  const home = placeAt(calibF);
  const own: (Pt[] | undefined)[] = [];
  for (const x of pts.length === 4 ? fixes : []) {
    const place = placeAt(x.f);
    if (place < 0 || place === home) continue;
    own[place] = x.pts.map((q, i) => {
      const u = applyH(found(x.f), pts[i]);
      return { x: q.x - u.x, y: q.y - u.y };
    });
  }
  const beside: (Pt[] | undefined)[] = [own[0]];
  moves.forEach((m, i) => (beside[i + 1] = own[i + 1] ?? (i + 1 === home ? undefined : m.lost ? beside[i] : m.back ? beside[i - 1] : undefined)));
  const none = pts.map(() => ({ x: 0, y: 0 }));
  /** while the camera moves, the correction goes evenly from the one before to the one after */
  const besideAt = (f: number, place: number): Pt[] | undefined => {
    if (place >= 0) return beside[place];
    const i = moves.findIndex((m) => f < m.f);
    if (!beside[i] && !beside[i + 1]) return undefined;
    const k = (f - moves[i].a) / (moves[i].f - moves[i].a);
    const to = beside[i + 1] ?? none;
    return (beside[i] ?? none).map((p, j) => ({ x: p.x + (to[j].x - p.x) * k, y: p.y + (to[j].y - p.y) * k }));
  };

  interface Pose {
    M: Mat3;
    inv: Mat3;
    pts: Pt[];
    calib: Calib | null;
  }
  const viewAt = (f: number) => {
    const i = lastView(views, f);
    return f <= views[i].b || i === views.length - 1 ? i : -1;
  };
  /** one per view, and one per frame (-1 - f) where the picture or the correction is on its way */
  const poses = new Map<number, Pose>();
  const fixed = beside.some(Boolean);
  const poseAt = (f: number): Pose => {
    const place = fixed ? placeAt(f) : 0;
    const view = place < 0 ? -1 : viewAt(f);
    const id = view < 0 ? -1 - f : view;
    let p = poses.get(id);
    if (!p) {
      let M = found(f);
      const d = fixed ? besideAt(f, place) : undefined;
      let q = pts.map((o) => applyH(M, o));
      if (d) {
        q = q.map((o, i) => ({ x: o.x + d[i].x, y: o.y + d[i].y }));
        M = solveHomography(pts, q) ?? M;
      }
      p = { M, inv: invert3(M) ?? SAME, pts: q, calib: buildCalib(preset, q) };
      poses.set(id, p);
    }
    return p;
  };
  return {
    base,
    moved: views.length > 1,
    at: (f) => poseAt(f).calib,
    ptsAt: (f) => poseAt(f).pts,
    viewAt,
    toBase: (f, p) => applyH(poseAt(f).inv, p),
    fromBase: (f, p) => applyH(poseAt(f).M, p),
    moves,
    placeAt,
    fixedAt: (f) => !!own[placeAt(f)],
  };
}

/** width = of the picture */
export const courtOf = (p: Pick<Project, 'preset' | 'calibPts' | 'calibF' | 'camera' | 'cameraAuto' | 'courtFixes' | 'fps'>, width: number): Court =>
  courtTrack(p.preset, p.calibPts, (p.cameraAuto && p.camera) || [], { fps: p.fps, width, calibF: p.calibF, fixes: p.courtFixes });

/** The same views, seen from the picture of frame f instead. */
function rebase(views: CameraView[], f: number): CameraView[] {
  const back = views.length ? invert3(track(views)(f)) : null;
  return back ? views.map((v) => ({ ...v, H: mul(v.H, back) })) : views;
}

/** Click a court point while frame f is shown. */
export function addCourtPt(p: Project, f: number, pt: Pt, width: number): Project {
  if (p.calibPts.length >= 4) return p;
  if (!p.calibPts.length) return { ...p, calibPts: [pt], calibF: f, camera: p.camera && rebase(p.camera, f), courtFixes: [] };
  return { ...p, calibPts: [...p.calibPts, courtOf(p, width).toBase(f, pt)] };
}

/** Can court points be moved while frame f is shown? Not while the camera is just moving. */
export const canMoveCourtPt = (p: Project, c: Court, f: number) => f === p.calibF || c.placeAt(f) >= 0;

/**
 * The user moved court point i to pt while frame f is shown. In the place where the points were set this changes the
 * calibration (all other places follow); in any other place it corrects only that one.
 */
export function moveCourtPt(p: Project, f: number, i: number, pt: Pt, width: number): Project {
  const c = courtOf(p, width);
  if (!canMoveCourtPt(p, c, f)) return p;
  const place = c.placeAt(f);
  if (f === p.calibF || place === c.placeAt(p.calibF)) {
    const q = c.toBase(f, pt);
    return { ...p, calibPts: p.calibPts.map((old, j) => (j === i ? q : old)) };
  }
  const pts = c.ptsAt(f).map((old, j) => (j === i ? pt : old));
  return { ...p, courtFixes: [...p.courtFixes.filter((x) => c.placeAt(x.f) !== place), { f, pts }] };
}

/** Give up the user's correction of the place where the camera stands in frame f. */
export function resetPlace(p: Project, f: number, width: number): Project {
  const { placeAt } = courtOf(p, width);
  return { ...p, courtFixes: p.courtFixes.filter((x) => placeAt(x.f) !== placeAt(f)) };
}

export function rescaleViews(views: CameraView[] | null, k: number): CameraView[] | null {
  if (!views) return views;
  const out: CameraView[] = [];
  for (const v of views) {
    const a = Math.max(Math.round(v.a * k), out.length ? out[out.length - 1].b + 1 : 0);
    const b = Math.round((v.b + 1) * k) - 1;
    if (b >= a) out.push({ ...v, a, b });
  }
  return out;
}
