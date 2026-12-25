import type { PresetId, Pt } from '../types';
import { applyH, invert3, solveHomography, wOf, type Mat3 } from './homography';
import { PRESETS } from './court';

export interface Calib {
  /** court metres -> video pixels */
  H: Mat3;
  /** video pixels -> court metres */
  Hinv: Mat3;
  /** sign of w for points on the visible side of the horizon */
  wSign: number;
}

export function buildCalib(preset: PresetId, imgPts: Pt[]): Calib | null {
  if (imgPts.length !== 4) return null;
  const H = solveHomography(PRESETS[preset].pts, imgPts);
  if (!H) return null;
  const Hinv = invert3(H);
  if (!Hinv) return null;
  return { H, Hinv, wSign: Math.sign(wOf(H, PRESETS[preset].pts[0])) || 1 };
}

export const toImg = (c: Calib, p: Pt): Pt => applyH(c.H, p);
export const toCourt = (c: Calib, p: Pt): Pt => applyH(c.Hinv, p);

/** True if the court point lies in front of the camera (projects to a real image point). */
export const isVisible = (c: Calib, p: Pt): boolean => Math.sign(wOf(c.H, p)) === c.wSign;

/**
 * Approximate image scale (px per metre) for an upright object standing at a court location.
 * The floor itself is foreshortened/stretched along the viewing direction, so we use the
 * largest *horizontal* image extent of a 1 m floor segment over all orientations, which
 * matches the scale of things perpendicular to the line of sight (like a standing person).
 */
export function pxPerMeter(c: Calib, p: Pt): number {
  let best = 0;
  for (let deg = 0; deg < 180; deg += 15) {
    const a = (deg * Math.PI) / 180;
    const dx = Math.cos(a) * 0.5;
    const dy = Math.sin(a) * 0.5;
    const p0 = toImg(c, { x: p.x - dx, y: p.y - dy });
    const p1 = toImg(c, { x: p.x + dx, y: p.y + dy });
    const w = Math.abs(p1.x - p0.x);
    if (Number.isFinite(w)) best = Math.max(best, w);
  }
  return best || NaN;
}

/** A circle on the court floor, projected into the image (a perspective-correct ellipse). */
export function projectCircle(c: Calib, center: Pt, r: number, n = 40): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(toImg(c, { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r }));
  }
  return out;
}
