import type { Key, Pt } from '../types';

/**
 * From heat maps to one shuttle path. The network marks everything that looks like a flying shuttle;
 * the path keeps the chain of spots that fits one smooth, fast flight best. Times are in units of
 * 1/30 s (dt = time between two analysed pictures), distances in video px.
 */

/** a possible shuttle position; peak = how sure the network is, 0..1 */
export interface Spot extends Pt {
  peak: number;
}

const SPOT_MIN = 0.15;
const PATH_MIN = 0.3;
/** fastest movement per 1/30 s, as a share of the picture width */
const MAX_STEP = 170 / 1920;
/** the chain may skip this long without starting a new flight */
const MAX_SKIP = 12;
const SKIP_COST = 0.45;
const SPEED_COST = 0.6;
/** a flying shuttle never hangs still: slower than this (share of the width per 1/30 s) costs up to HANG_COST */
const HANG_STEP = 4 / 1920;
const HANG_COST = 0.5;
/** a path that stays within STILL_PX (share of the width) for STILL_T is a shuttle lying around, a hand or a leg */
const STILL_PX = 40 / 1920;
const STILL_T = 30;

/** Connected areas of a w×h heat map as spots in video px (sx, sy = video px per heat px). Clears the map. */
export function heatSpots(heat: Float32Array, w: number, h: number, sx: number, sy: number): Spot[] {
  const out: Spot[] = [];
  const stack: number[] = [];
  for (let start = 0; start < heat.length; start++) {
    if (heat[start] <= SPOT_MIN) continue;
    let sum = 0;
    let mx = 0;
    let my = 0;
    let peak = 0;
    const visit = (i: number) => {
      const v = heat[i];
      const x = i % w;
      sum += v;
      mx += v * x;
      my += v * ((i - x) / w);
      peak = Math.max(peak, v);
      heat[i] = 0;
      stack.push(i);
    };
    visit(start);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w;
      const y = (i - x) / w;
      for (let b = Math.max(0, y - 1); b <= Math.min(h - 1, y + 1); b++)
        for (let a = Math.max(0, x - 1); a <= Math.min(w - 1, x + 1); a++) if (heat[b * w + a] > SPOT_MIN) visit(b * w + a);
    }
    out.push({ x: (mx / sum + 0.5) * sx, y: (my / sum + 0.5) * sy, peak });
  }
  return out;
}

/** The best chain through the spots of all pictures; null where the shuttle was not found. */
export function bestPath(spots: Spot[][], dt: number, width: number): (Pt | null)[] {
  const vmax = MAX_STEP * width;
  const gap = Math.max(1, Math.round(MAX_SKIP / dt));
  const nodes: { i: number; s: Spot }[] = [];
  /** first node of picture i */
  const first: number[] = [];
  for (let i = 0; i < spots.length; i++) {
    first.push(nodes.length);
    for (const s of spots[i]) if (s.peak > PATH_MIN) nodes.push({ i, s });
  }
  const path: (Pt | null)[] = new Array<Pt | null>(spots.length).fill(null);
  if (!nodes.length) return path;
  const score: number[] = [];
  const back: number[] = [];
  /** best chain end among nodes 0..k */
  const bestUpTo: number[] = [];
  nodes.forEach(({ i, s }, j) => {
    const lo = first[Math.max(0, i - gap)];
    let sc = s.peak;
    let bk = -1;
    let best = 0;
    for (let k = lo; k < first[i]; k++) {
      const d = i - nodes[k].i;
      const v = Math.hypot(nodes[k].s.x - s.x, nodes[k].s.y - s.y) / (d * dt);
      if (v > vmax) continue;
      const hang = HANG_COST * Math.max(0, 1 - v / (HANG_STEP * width));
      const c = score[k] - SKIP_COST * (d - 1) * dt - SPEED_COST * (v / vmax) ** 2 - hang;
      if (c > best) {
        best = c;
        sc = s.peak + c;
        bk = k;
      }
    }
    // after a long pause (shuttle out of the picture) a new flight continues the old chain
    if (lo > 0) {
      const k = bestUpTo[lo - 1];
      const c = s.peak + score[k] - SKIP_COST * gap * dt;
      if (c > sc) {
        sc = c;
        bk = k;
      }
    }
    score.push(sc);
    back.push(bk);
    bestUpTo.push(j && score[bestUpTo[j - 1]] >= sc ? bestUpTo[j - 1] : j);
  });
  for (let j = bestUpTo[nodes.length - 1]; j >= 0; j = back[j]) path[nodes[j].i] = { x: nodes[j].s.x, y: nodes[j].s.y };
  return dropStill(path, dt, width);
}

/** Remove stretches that hardly move for about a second. */
function dropStill(path: (Pt | null)[], dt: number, width: number): (Pt | null)[] {
  const out = path.slice();
  const seen = path.flatMap((p, i) => (p ? [i] : []));
  for (let a = 0; a < seen.length; a++) {
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    let b = a;
    for (; b < seen.length && (seen[b] - seen[a]) * dt <= STILL_T; b++) {
      if (b > a && (seen[b] - seen[b - 1]) * dt > 6) break;
      const p = path[seen[b]]!;
      x0 = Math.min(x0, p.x);
      x1 = Math.max(x1, p.x);
      y0 = Math.min(y0, p.y);
      y1 = Math.max(y1, p.y);
    }
    if ((seen[b - 1] - seen[a]) * dt >= 0.8 * STILL_T && Math.hypot(x1 - x0, y1 - y0) < STILL_PX * width)
      for (let k = a; k < b; k++) out[seen[k]] = null;
  }
  return out;
}

/** a shuttle unseen for longer than this did not just pass behind something */
const LOST_S = 1;
/** and no flight takes longer than this, in or out of the picture */
const FLIGHT_S = 3;
/** it left the picture if it would have reached the border within this time */
const EXIT_S = 0.3;

/**
 * Path to keys. Where the shuttle flew out of the picture the gap is left open (the flight across it
 * gets predicted); where it got lost inside the picture the path ends.
 */
export function pathKeys(path: (Pt | null)[], frames: number[], fps: number, W: number, H: number): Key[] {
  const keys: Key[] = [];
  const r = (v: number) => Math.round(v * 10) / 10;
  /** would the shuttle at key a, moving as it did between b and a, leave the picture? */
  const leaves = (a: Key, b: Key | undefined) => {
    if (!b || Math.abs(a.f - b.f) > 0.5 * fps) return false;
    const k = (EXIT_S * fps) / Math.abs(a.f - b.f);
    const x = a.x + (a.x - b.x) * k;
    const y = a.y + (a.y - b.y) * k;
    return x < 0 || y < 0 || x > W || y > H;
  };
  const seen = path.flatMap((p, i): Key[] => (p ? [{ f: frames[i], x: r(p.x), y: r(p.y), auto: true }] : []));
  seen.forEach((k, i) => {
    const prev = seen[i - 1];
    const gap = prev ? (k.f - prev.f) / fps : 0;
    if (gap > FLIGHT_S || (gap > LOST_S && !leaves(prev, seen[i - 3]) && !leaves(k, seen[i + 2])))
      keys.push({ f: prev.f + 1, x: 0, y: 0, hidden: true, auto: true });
    keys.push(k);
  });
  return keys;
}
