import type { Detection, Mode, Project, Pt } from '../types';
import { isVisible, toImg, type Calib } from '../calibration/calib';
import { NET_LINE, POINT_NAMES, courtLines } from '../calibration/court';
import type { Derived } from '../analysis/derive';
import { CYAN, MAGENTA, NEON, font, withAlpha } from '../hud/theme';

/** Court line overlay projected with the homography (clipped at the horizon). */
export function drawCourtLines(ctx: CanvasRenderingContext2D, calib: Calib, s: number, alpha = 0.8) {
  ctx.save();
  ctx.strokeStyle = withAlpha(NEON, alpha);
  ctx.shadowColor = NEON;
  ctx.shadowBlur = 6 * s;
  ctx.lineWidth = 2 * s;
  const segs = [...courtLines(), NET_LINE];
  for (const [a, b] of segs) {
    // subdivide so lines crossing behind the camera are dropped piecewise
    const N = 24;
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i <= N; i++) {
      const c: Pt = { x: a.x + ((b.x - a.x) * i) / N, y: a.y + ((b.y - a.y) * i) / N };
      if (!isVisible(calib, c)) {
        pen = false;
        continue;
      }
      const p = toImg(calib, c);
      if (pen) ctx.lineTo(p.x, p.y);
      else ctx.moveTo(p.x, p.y);
      pen = true;
    }
    ctx.stroke();
  }
  ctx.restore();
}

export interface EditorState {
  mode: Mode;
  selected: number;
  detections: Detection[] | null;
  dragIndex: number | null;
  /** the court points as they lie in this frame's picture */
  pts: Pt[];
}

export function renderEditor(
  ctx: CanvasRenderingContext2D,
  f: number,
  p: Project,
  d: Derived,
  calib: Calib | null,
  ui: EditorState,
  s: number,
) {
  ctx.save();
  if (ui.mode === 'calibrate') {
    if (calib && !p.hud.courtLines) drawCourtLines(ctx, calib, s);
    const { pts } = ui;
    if (pts.length > 1) {
      ctx.strokeStyle = withAlpha(CYAN, 0.8);
      ctx.setLineDash([6 * s, 4 * s]);
      ctx.lineWidth = 1.5 * s;
      ctx.beginPath();
      pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
      if (pts.length === 4) ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
    }
    pts.forEach((q, i) => {
      ctx.strokeStyle = CYAN;
      ctx.fillStyle = i === ui.dragIndex ? withAlpha(MAGENTA, 0.6) : withAlpha(CYAN, 0.25);
      ctx.lineWidth = 2 * s;
      ctx.beginPath();
      ctx.arc(q.x, q.y, 9 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(q.x - 14 * s, q.y);
      ctx.lineTo(q.x + 14 * s, q.y);
      ctx.moveTo(q.x, q.y - 14 * s);
      ctx.lineTo(q.x, q.y + 14 * s);
      ctx.stroke();
      ctx.fillStyle = CYAN;
      ctx.font = font(14 * s, 800);
      ctx.fillText(POINT_NAMES[i], q.x + 12 * s, q.y - 10 * s);
    });
  }

  if (ui.mode === 'players') {
    p.players.slice(0, p.numPlayers).forEach((pl, i) => {
      const key = pl.keys.find((k) => k.f === f);
      const ser = d.players[i];
      const x = ser?.img[2 * f];
      const y = ser?.img[2 * f + 1];
      if (x === undefined || Number.isNaN(x)) return;
      ctx.strokeStyle = pl.color;
      ctx.lineWidth = (i === ui.selected ? 2.5 : 1.2) * s;
      ctx.setLineDash(i === ui.selected ? [] : [4 * s, 3 * s]);
      ctx.beginPath();
      ctx.arc(x, y, 22 * s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      if (key) {
        // keyframe diamond
        ctx.fillStyle = pl.color;
        ctx.beginPath();
        ctx.moveTo(x, y - 6 * s);
        ctx.lineTo(x + 6 * s, y);
        ctx.lineTo(x, y + 6 * s);
        ctx.lineTo(x - 6 * s, y);
        ctx.closePath();
        ctx.fill();
      }
    });
  }

  if (ui.detections) {
    ctx.strokeStyle = withAlpha('#ffffff', 0.7);
    ctx.lineWidth = 1.5 * s;
    ctx.font = font(10 * s, 600);
    ctx.fillStyle = '#ffffff';
    for (const det of ui.detections) {
      ctx.strokeRect(det.x, det.y, det.w, det.h);
      ctx.fillText(det.score.toFixed(2), det.x + 2 * s, det.y - 3 * s);
    }
  }

  if (ui.mode === 'shuttle') {
    // path preview ±60 frames
    const img = d.shuttle.img;
    ctx.strokeStyle = withAlpha(CYAN, 0.5);
    ctx.setLineDash([3 * s, 4 * s]);
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    let pen = false;
    for (let i = Math.max(0, f - 60); i < Math.min(d.n, f + 60); i++) {
      if (Number.isNaN(img[2 * i])) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(img[2 * i], img[2 * i + 1]);
      else ctx.moveTo(img[2 * i], img[2 * i + 1]);
      pen = true;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // current (possibly predicted / off-frame) position
    if (!Number.isNaN(img[2 * f])) {
      ctx.strokeStyle = d.shuttle.predicted[f] ? withAlpha(CYAN, 0.9) : withAlpha('#ffffff', 0.7);
      ctx.setLineDash(d.shuttle.predicted[f] ? [4 * s, 3 * s] : []);
      ctx.lineWidth = 1.5 * s;
      ctx.beginPath();
      ctx.arc(img[2 * f], img[2 * f + 1], 18 * s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const k of p.shuttle) {
      if (Math.abs(k.f - f) > 60 || k.hidden) continue;
      const isCur = k.f === f;
      ctx.fillStyle = k.hit ? MAGENTA : isCur ? '#ffffff' : withAlpha(CYAN, 0.8);
      ctx.beginPath();
      ctx.arc(k.x, k.y, (isCur ? 6 : 3) * s, 0, Math.PI * 2);
      ctx.fill();
      if (isCur) {
        ctx.strokeStyle = k.hit ? MAGENTA : CYAN;
        ctx.lineWidth = 2 * s;
        ctx.beginPath();
        ctx.arc(k.x, k.y, 13 * s, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}
