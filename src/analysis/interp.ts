import type { Key, Pt } from '../types';
import type { Court } from '../calibration/moves';
import { gapPredictor } from './predict';

/**
 * A knock of the camera is no movement of players and shuttle. So all keys are first put where they would lie in the
 * picture the court points were set in (the base picture), joined and smoothed there, and then put back. Body heights
 * stay as they are: a knock hardly changes them.
 */
export function keysInBase(keys: Key[], court: Court): Key[] {
  return keys.map((k) => {
    const q = court.toBase(k.f, k);
    return q === k ? k : { ...k, ...q };
  });
}

/** An interleaved path in the base picture -> the same path in the picture of each frame. */
export function inFrames(xy: Float32Array, court: Court): Float32Array {
  const out = xy.slice();
  for (let f = 0; 2 * f < xy.length; f++) {
    if (Number.isNaN(xy[2 * f])) continue;
    const q = court.fromBase(f, { x: xy[2 * f], y: xy[2 * f + 1] });
    out[2 * f] = q.x;
    out[2 * f + 1] = q.y;
  }
  return out;
}

/** How much bigger something at point p of the base picture looks in the picture of frame f. */
export function zoomAt(court: Court, f: number, p: Pt): number {
  if (!court.moved) return 1;
  const a = court.fromBase(f, p);
  const b = court.fromBase(f, { x: p.x + 1, y: p.y });
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** px per frame, of a picture 1920 wide */
const JOLT = 4;

/**
 * True when the camera is moved so fast at this key that the views before and after it don't tell well enough where it
 * looks right then (in a slow move they do).
 */
export function jolted(court: Court, k: Key, width: number): boolean {
  // frames in which it stands still share their court points
  const pts = court.ptsAt(k.f);
  if (pts === court.ptsAt(k.f - 1) || pts === court.ptsAt(k.f + 1)) return false;
  const q = court.fromBase(k.f - 1, court.toBase(k.f, k));
  return Math.hypot(q.x - k.x, q.y - k.y) > (JOLT * width) / 1920;
}

/** Index of the last key with k.f <= f, or -1. Keys must be sorted by f. */
export function lastKeyIndex(keys: Key[], f: number): number {
  let lo = 0;
  let hi = keys.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].f <= f) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export interface Sample {
  x: number;
  y: number;
  h?: number;
  pred?: boolean;
}

/**
 * Player-style sampling: linear between keys, hold after the last key,
 * invisible before the first key or after a hidden key.
 */
export function samplePlayer(keys: Key[], f: number): Sample | null {
  const i = lastKeyIndex(keys, f);
  if (i < 0) return null;
  const a = keys[i];
  if (a.hidden) return null;
  const b = keys[i + 1];
  if (f === a.f || !b || b.hidden) return { x: a.x, y: a.y, h: a.h, pred: a.pred };
  const t = (f - a.f) / (b.f - a.f);
  const h = a.h !== undefined && b.h !== undefined ? a.h + (b.h - a.h) * t : (a.h ?? b.h);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, h, pred: a.pred || b.pred };
}

/** Fill an interleaved [x0,y0,x1,y1,...] series (NaN = missing) for frames 0..n-1. */
export function playerSeries(keys: Key[], n: number): { xy: Float32Array; h: Float32Array; predicted: Uint8Array } {
  const xy = new Float32Array(n * 2).fill(NaN);
  const h = new Float32Array(n).fill(NaN);
  const predicted = new Uint8Array(n);
  if (!keys.length) return { xy, h, predicted };
  let j = -1;
  for (let f = 0; f < n; f++) {
    while (j + 1 < keys.length && keys[j + 1].f <= f) j++;
    if (j < 0) continue;
    const a = keys[j];
    if (a.hidden) continue;
    const b = keys[j + 1];
    let x = a.x;
    let y = a.y;
    let hh = a.h ?? NaN;
    if (a.pred || (b?.pred && f > a.f)) predicted[f] = 1;
    if (b && !b.hidden && b.f > a.f) {
      const t = (f - a.f) / (b.f - a.f);
      x += (b.x - a.x) * t;
      y += (b.y - a.y) * t;
      if (a.h !== undefined && b.h !== undefined) hh = a.h + (b.h - a.h) * t;
    }
    xy[2 * f] = x;
    xy[2 * f + 1] = y;
    h[f] = hh;
  }
  return { xy, h, predicted };
}

export interface ShuttleInterpOptions {
  /** consecutive keys further apart than this start a new path */
  maxGap: number;
  /** gaps longer than this (and ≤ maxGap) are treated as "shuttle not seen" and predicted */
  predictGap: number;
  predict: boolean;
}

/**
 * Shuttle interpolation: cubic Hermite (Catmull-Rom style tangents, non-uniform spacing)
 * between clicked keys. Segments break at hidden keys, very long gaps, and at hit keys
 * (so the path keeps a sharp corner where the racket strikes). Unusually long gaps inside
 * a segment (shuttle out of frame) are filled with a parabola fitted to both sides.
 */
export function shuttleSeries(keys: Key[], n: number, o: ShuttleInterpOptions): { xy: Float32Array; predicted: Uint8Array } {
  const xy = new Float32Array(n * 2).fill(NaN);
  const predicted = new Uint8Array(n);
  const segments: Key[][] = [];
  let cur: Key[] = [];
  for (const k of keys) {
    if (k.hidden) {
      if (cur.length) segments.push(cur);
      cur = [];
      continue;
    }
    if (cur.length && k.f - cur[cur.length - 1].f > o.maxGap) {
      segments.push(cur);
      cur = [];
    }
    cur.push(k);
    if (k.hit && cur.length > 1) {
      segments.push(cur);
      cur = [k];
    }
  }
  if (cur.length) segments.push(cur);

  // gaps are predicted across hit-split segments too: use all visible keys for the fit context
  const visible = keys.filter((k) => !k.hidden);

  for (const seg of segments) {
    if (seg.length === 1) {
      const k = seg[0];
      if (k.f >= 0 && k.f < n) {
        xy[2 * k.f] = k.x;
        xy[2 * k.f + 1] = k.y;
      }
      continue;
    }
    const m = seg.length;
    const tx: number[] = [];
    const ty: number[] = [];
    for (let j = 0; j < m; j++) {
      const a = seg[Math.max(0, j - 1)];
      const b = seg[Math.min(m - 1, j + 1)];
      const df = b.f - a.f || 1;
      tx.push((b.x - a.x) / df);
      ty.push((b.y - a.y) / df);
    }
    for (let j = 0; j < m - 1; j++) {
      const a = seg[j];
      const b = seg[j + 1];
      const span = b.f - a.f;
      let pred: ((u: number) => Pt) | null = null;
      if (o.predict && span > o.predictGap) {
        const vi = visible.indexOf(a);
        const before = visible.slice(Math.max(0, vi - 4), vi + 1).filter((k) => a.f - k.f <= o.maxGap);
        const after = visible.slice(vi + 1, vi + 6).filter((k) => k.f - b.f <= o.maxGap);
        pred = gapPredictor(before, after);
      }
      for (let f = a.f; f <= b.f; f++) {
        if (f < 0 || f >= n) continue;
        const t = span ? (f - a.f) / span : 0;
        if (pred) {
          const p = pred(t);
          xy[2 * f] = p.x;
          xy[2 * f + 1] = p.y;
          if (f > a.f && f < b.f) predicted[f] = 1;
          continue;
        }
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        xy[2 * f] = h00 * a.x + h10 * span * tx[j] + h01 * b.x + h11 * span * tx[j + 1];
        xy[2 * f + 1] = h00 * a.y + h10 * span * ty[j] + h01 * b.y + h11 * span * ty[j + 1];
      }
    }
  }
  return { xy, predicted };
}

/** Centered moving average over an interleaved xy series, skipping NaNs. */
export function smoothXY(src: Float32Array, r: number): Float32Array {
  if (r <= 0) return src.slice();
  const n = src.length / 2;
  const out = new Float32Array(src.length).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(src[2 * i])) continue;
    let sx = 0;
    let sy = 0;
    let c = 0;
    for (let k = -r; k <= r; k++) {
      const j = i + k;
      if (j < 0 || j >= n || Number.isNaN(src[2 * j])) continue;
      sx += src[2 * j];
      sy += src[2 * j + 1];
      c++;
    }
    out[2 * i] = sx / c;
    out[2 * i + 1] = sy / c;
  }
  return out;
}

export function smooth1(src: Float32Array, r: number): Float32Array {
  if (r <= 0) return src.slice();
  const out = new Float32Array(src.length).fill(NaN);
  for (let i = 0; i < src.length; i++) {
    if (Number.isNaN(src[i])) continue;
    let s = 0;
    let c = 0;
    for (let k = -r; k <= r; k++) {
      const v = src[i + k];
      if (v === undefined || Number.isNaN(v)) continue;
      s += v;
      c++;
    }
    out[i] = s / c;
  }
  return out;
}
