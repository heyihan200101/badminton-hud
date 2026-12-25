import type { Detection } from '../types';
import type { Rect } from './tiles';

/** a box ending this close (px) to the border of a tile is probably cut off there */
const EDGE = 6;

/** True if the tile, not the picture itself, cuts this person off. */
export const cutByTile = (d: Rect, t: Rect, W: number, H: number) =>
  (t.x > 1 && d.x < t.x + EDGE) ||
  (t.y > 1 && d.y < t.y + EDGE) ||
  (t.x + t.w < W - 1 && d.x + d.w > t.x + t.w - EDGE) ||
  (t.y + t.h < H - 1 && d.y + d.h > t.y + t.h - EDGE);

export function iou(a: Detection, b: Detection) {
  const inter = overlap(a, b);
  return inter / (a.w * a.h + b.w * b.h - inter + 1e-9);
}

/** Shared area of two boxes. */
function overlap(a: Detection, b: Detection) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ix * iy;
}

export function nms(dets: Detection[], thr: number): Detection[] {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const d of sorted) if (!kept.some((k) => iou(k, d) > thr)) kept.push(d);
  return kept;
}

/**
 * Merge detections from overlapping passes. A small box inside a bigger one is only dropped when it
 * is a piece of the same person: cut off by a tile border, or sharing the head with the bigger box.
 * Anything else is somebody standing behind (e.g. a player behind a passer-by close to the camera).
 */
export function mergeDetections(all: Detection[]): Detection[] {
  const whole = nms(all.filter((d) => !d.cut), 0.55);
  const pieces = nms(all.filter((d) => d.cut), 0.55);
  const out: Detection[] = [];
  const inside = (d: Detection, k: Detection) => overlap(k, d) / Math.min(k.w * k.h, d.w * d.h);
  for (const d of [...whole.sort((a, b) => b.w * b.h - a.w * a.h), ...pieces.sort((a, b) => b.w * b.h - a.w * a.h)]) {
    const same = (k: Detection) => {
      if (d.cut || k.cut) return inside(d, k) > 0.6;
      const sameHead = Math.abs(d.y - k.y) < 0.08 * k.h && Math.abs(d.x + d.w / 2 - k.x - k.w / 2) < 0.25 * k.w;
      return inside(d, k) > 0.6 && sameHead;
    };
    if (!out.some(same)) out.push(d);
  }
  return out;
}
