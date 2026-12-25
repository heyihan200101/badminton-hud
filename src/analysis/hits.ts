import type { Pt } from '../types';

/**
 * Finds the shots in a shuttle path. Times are in units of 1/30 s, positions in px of a picture 1920 wide.
 *
 * 1. One flight between two contacts, seen in the picture, is close to a + b·t + c·t² + d·exp(-t/T1) in x and y:
 *    constant acceleration (gravity, perspective) plus the quick slowing-down right after a hard shot.
 *    A few wrong points cost a fixed amount, missing ones nothing.
 * 2. The path is split into the cheapest chain of such flights.
 * 3. Every joint between two flights may be a contact. It counts by how suddenly the speed changes, whether the
 *    two curves really meet, whether a racket can reach it, and whether it isn't just the floor.
 * 4. The contacts are chosen together: some time apart, and preferably from the two sides of the net in turn.
 */

/** position noise of the path (px) */
const SIGMA = 4;
/** a point costs at most CUT² */
const CUT = 3;
/** cost of one more flight */
const FLIGHT_COST = 30;
/** slowing-down time of a fast shuttle */
const T1 = 4;
/** px per 1/30 s: falling and then rising faster than this is not one flight */
const TURN = 2;
/** longest flight (3 s) */
export const LONGEST = 90;
/** faster than this is a jump to another object */
const MAX_SPEED = 170;
/** speed change (body heights per 1/30 s) at which a joint is half believed */
const SUDDEN = 0.05;
/** the speeds are measured over this time before and after the contact */
const SPAN = 3;
/** this far from every seen point a contact is half believed */
const BLIND = 5;
/** body heights outside the racket's reach at which a joint is half believed */
const REACH = 0.3;
/** body heights the curves may miss each other by */
const MEET = 0.3;
/** body heights above the feet below which a weak rebound is the floor */
const LOW = 0.5;
/** two contacts can't be closer */
const MIN_GAP = 8;
/** a contact that keeps less speed than this and is not followed by another one is the net, the floor or a hand */
const DEAD = 0.5;
/** price of two shots in a row from the same side */
const SAME_SIDE = 0.25;
const MIN_SCORE = 0.5;

export interface PathPoint extends Pt {
  /** time in 1/30 s */
  t: number;
}

/** Feet and body height of a player at a time, or null. */
export type FeetAt = (player: number, t: number) => { x: number; y: number } | null;

export interface Scene {
  /** number of players, their feet, and the side of the net they play on at a time (0 / 1, -1 = unknown) */
  players: number;
  feet: FeetAt;
  side: (player: number, t: number) => number;
  /** standing body height (px) of a player whose feet are at picture height y */
  body: (y: number) => number;
}

export interface Flight {
  t0: number;
  t1: number;
  /** first and last time that lie on the curve */
  on0: number;
  on1: number;
  /** curve relative to (ox, oy) */
  cx: number[];
  cy: number[];
  ox: number;
  oy: number;
}

/** Where two flights meet (or where the first one after a pause begins). */
export interface Joint {
  t: number;
  x: number;
  y: number;
  /** speed before and after */
  before: Pt;
  after: Pt;
  /** how far the curves miss each other */
  gap: number;
  /** 1 = falls before and hardly rises after */
  weak: number;
  /** score per player; one more entry when nobody was tracked */
  scores: number[];
  /** share of the speed that is kept */
  kept: number;
  /** distance of each player from the usual contact point */
  usual: number[];
}

export interface Hit {
  t: number;
  score: number;
  /** -1 = unknown */
  player: number;
  /** side of the net it was hit from, -1 = unknown */
  side: number;
  x: number;
  y: number;
}

const half = (x: number, x0: number) => 1 / (1 + (x / x0) ** 4);
const len = (p: Pt) => Math.hypot(p.x, p.y);

/** Solves the 4×4 system a·c = b for two right-hand sides, in place. */
function solve4(a: Float64Array, bx: Float64Array, by: Float64Array) {
  for (let i = 0; i < 4; i++) {
    let p = i;
    for (let r = i + 1; r < 4; r++) if (Math.abs(a[4 * r + i]) > Math.abs(a[4 * p + i])) p = r;
    if (p !== i) {
      for (let k = i; k < 4; k++) [a[4 * i + k], a[4 * p + k]] = [a[4 * p + k], a[4 * i + k]];
      [bx[i], bx[p]] = [bx[p], bx[i]];
      [by[i], by[p]] = [by[p], by[i]];
    }
    for (let r = i + 1; r < 4; r++) {
      const m = a[4 * r + i] / a[4 * i + i];
      for (let k = i; k < 4; k++) a[4 * r + k] -= m * a[4 * i + k];
      bx[r] -= m * bx[i];
      by[r] -= m * by[i];
    }
  }
  for (let i = 3; i >= 0; i--) {
    for (let k = i + 1; k < 4; k++) {
      bx[i] -= a[4 * i + k] * bx[k];
      by[i] -= a[4 * i + k] * by[k];
    }
    bx[i] /= a[4 * i + i];
    by[i] /= a[4 * i + i];
  }
}

const REG = [1e-6, 1e-4, 1e-5, 1e-5].map((v) => v * SIGMA ** 2);
const at = (c: number[], dt: number) => c[0] + c[1] * dt + (c[2] * dt * dt) / 100 + c[3] * Math.exp(-dt / T1);
const pos = (f: Flight, t: number): Pt => ({ x: f.ox + at(f.cx, t - f.t0), y: f.oy + at(f.cy, t - f.t0) });
/** mean speed between t and t + dt */
function speed(f: Flight, t: number, dt: number): Pt {
  const a = pos(f, t);
  const b = pos(f, t + dt);
  return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
}

/** Cheapest chain of flights through the whole path. `pause` lets the page breathe during long paths. */
export async function split(p: PathPoint[], pause: (done: number) => Promise<void> | void): Promise<Flight[]> {
  const n = p.length;
  const best = new Float64Array(n + 1).fill(1e18);
  best[0] = 0;
  const keep: { s: number; cx: number[]; cy: number[] }[] = [];
  const M = LONGEST + 2;
  const t = new Float64Array(M);
  const e1 = new Float64Array(M);
  const qx = new Float64Array(M);
  const qy = new Float64Array(M);
  const w = new Float64Array(M);
  const r2 = new Float64Array(M);
  const A = new Float64Array(16);
  const bx = new Float64Array(4);
  const by = new Float64Array(4);
  for (let s = 0; s < n; s++) {
    await pause(s / n);
    let m = 0;
    while (s + m < n && p[s + m].t <= p[s].t + LONGEST && m < M) {
      t[m] = p[s + m].t - p[s].t;
      e1[m] = Math.exp(-t[m] / T1);
      qx[m] = p[s + m].x - p[s].x;
      qy[m] = p[s + m].y - p[s].y;
      m++;
    }
    for (let k = 0; k < m; k++) {
      // fit points 0..k, wrong ones count less and less
      w.fill(1, 0, k + 1);
      let cost = 0;
      for (let round = 0; round < 5; round++) {
        A.fill(0);
        bx.fill(0);
        by.fill(0);
        for (let i = 0; i <= k; i++) {
          const b1 = t[i];
          const b2 = (b1 * b1) / 100;
          const b3 = e1[i];
          const v = w[i];
          A[0] += v;
          A[1] += v * b1;
          A[2] += v * b2;
          A[3] += v * b3;
          A[5] += v * b1 * b1;
          A[6] += v * b1 * b2;
          A[7] += v * b1 * b3;
          A[10] += v * b2 * b2;
          A[11] += v * b2 * b3;
          A[15] += v * b3 * b3;
          const x = v * qx[i];
          const y = v * qy[i];
          bx[0] += x;
          bx[1] += x * b1;
          bx[2] += x * b2;
          bx[3] += x * b3;
          by[0] += y;
          by[1] += y * b1;
          by[2] += y * b2;
          by[3] += y * b3;
        }
        A[4] = A[1];
        A[8] = A[2];
        A[9] = A[6];
        A[12] = A[3];
        A[13] = A[7];
        A[14] = A[11];
        for (let i = 0; i < 4; i++) A[5 * i] += REG[i];
        solve4(A, bx, by);
        cost = 0;
        for (let i = 0; i <= k; i++) {
          const b2 = (t[i] * t[i]) / 100;
          const dx = bx[0] + bx[1] * t[i] + bx[2] * b2 + bx[3] * e1[i] - qx[i];
          const dy = by[0] + by[1] * t[i] + by[2] * b2 + by[3] * e1[i] - qy[i];
          r2[i] = (dx * dx + dy * dy) / SIGMA ** 2;
          w[i] = 1 / (1 + r2[i] / CUT ** 2) ** 2;
          cost += Math.min(r2[i], CUT ** 2);
        }
      }
      // a shuttle that falls can't rise again by itself
      let fall = -1e9;
      let turn = -1e9;
      for (let i = 0; i < k; i++) {
        const dt = t[i + 1] - t[i];
        const vy = by[1] + (by[2] * (t[i + 1] + t[i])) / 100 + (by[3] * (e1[i + 1] - e1[i])) / dt;
        fall = Math.max(fall, vy);
        turn = Math.max(turn, Math.min(fall, -vy));
      }
      if (turn > TURN) cost += 2 * FLIGHT_COST;
      const total = best[s] + cost + FLIGHT_COST;
      if (total < best[s + 1 + k]) {
        best[s + 1 + k] = total;
        keep[s + 1 + k] = { s, cx: [...bx], cy: [...by] };
      }
    }
  }
  const out: Flight[] = [];
  for (let e = n; e > 0; ) {
    const { s, cx, cy } = keep[e];
    const f: Flight = { t0: p[s].t, t1: p[e - 1].t, on0: p[s].t, on1: p[e - 1].t, cx, cy, ox: p[s].x, oy: p[s].y };
    const on = p.slice(s, e).filter((q) => {
      const c = pos(f, q.t);
      return Math.hypot(c.x - q.x, c.y - q.y) < CUT * SIGMA;
    });
    if (on.length) {
      f.on0 = on[0].t;
      f.on1 = on[on.length - 1].t;
    }
    out.unshift(f);
    e = s;
  }
  return out;
}

/** All joints between the flights of a path. */
export async function findJoints(path: PathPoint[], scene: Scene, pause: (done: number) => Promise<void> | void = () => {}): Promise<Joint[]> {
  if (path.length < 4) return [];
  const flights = await split(path, pause);
  const N = scene.players;

  /** Score of a contact at time t and place q for every player; first = nothing before it. */
  const rate = (t: number, q: Pt, before: Pt, after: Pt, gap: number, blind: number, first: boolean): Joint => {
    const change = Math.hypot(after.x - before.x, after.y - before.y);
    const move = len(before) + len(after);
    const weak = before.y > 0 ? half(Math.max(0, -after.y) / before.y, 1) : 0;
    const scores: number[] = [];
    const usual: number[] = [];
    let anybody = false;
    for (let i = 0; i < N; i++) {
      const p = scene.feet(i, t);
      let score = 0;
      if (p) {
        anybody = true;
        const h = Math.max(40, scene.body(p.y));
        const dx = Math.abs(q.x - p.x) / h;
        const up = (p.y - q.y) / h;
        // arm and racket: 0.8 body heights to each side, from the floor to 1.6 body heights
        const far = Math.hypot(Math.max(0, dx - 0.8), Math.max(0, up - 1.6, -up));
        usual.push(Math.hypot(dx, up - 0.9));
        // the first contact never sends the shuttle downwards
        if (len(after) < MAX_SPEED && !(first && after.y > 0))
          score =
            (1 - half(change / h, SUDDEN)) *
            half(gap / (MEET * h + move), 1) *
            half(far, REACH) *
            half(blind, BLIND) *
            (1 - weak * half(Math.max(0, up), LOW));
      } else usual.push(Infinity);
      scores.push(score);
    }
    if (!anybody) scores.push(0.7 * (1 - half(change / 200, SUDDEN)) * half(gap / (MEET * 200 + move), 1));
    return { t, x: q.x, y: q.y, before, after, gap, weak, scores, usual, kept: 9 };
  };

  return flights.map((R, i) => {
    const L = i && R.t0 - flights[i - 1].t1 <= LONGEST ? flights[i - 1] : null;
    if (!L) return rate(R.on0, pos(R, R.on0), { x: 0, y: 0 }, speed(R, R.on0, SPAN), 0, 0, true);
    // the contact is where the two curves come closest
    let t = 0;
    let gap = Infinity;
    const from = L.on1 - 1;
    for (let k = 0; from + 0.1 * k < R.t0 + 1.01; k++) {
      const u = from + 0.1 * k;
      const a = pos(L, u);
      const b = pos(R, u);
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < gap) {
        gap = d;
        t = u;
      }
    }
    const a = pos(L, t);
    const b = pos(R, t);
    const after = speed(R, t, SPAN);
    const before = speed(L, t, -SPAN);
    const j = rate(t, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, before, after, gap, Math.max(0, Math.min(t - L.on1, R.t0 - t)), false);
    j.kept = len(after) / Math.max(1e-6, len(before));
    if (gap > Math.max(len(before) + len(after), 5 * SIGMA)) {
      // the curves don't meet: the path jumped from something else to the shuttle, so the flight begins here
      const u = Math.min(R.t0, Math.max(L.on1 + 1, R.on0 - 1));
      const k = rate(u, { x: R.ox, y: R.oy }, { x: 0, y: 0 }, speed(R, u, SPAN), 0, 0, true);
      // only counts when another contact follows
      if (Math.max(...k.scores) > Math.max(...j.scores)) return { ...k, kept: 0 };
    }
    return j;
  });
}

/** The joints that are shots, and who most likely hit them. */
export function chooseHits(joints: Joint[], scene: Scene): Hit[] {
  const N = scene.players;
  const c = joints.flatMap((j) => {
    if (Math.max(...j.scores) < MIN_SCORE) return [];
    const sides = j.usual.map((_, i) => scene.side(i, j.t));
    return j.scores.flatMap((score, player) => {
      if (score < MIN_SCORE) return [];
      const nearest = Math.min(...j.usual.filter((_, k) => sides[k] === sides[player]));
      const worth = score - MIN_SCORE - (player < N ? 0.3 * (j.usual[player] - nearest) : 0);
      const hit: Hit = { t: j.t, score, player: player < N ? player : -1, side: sides[player] ?? -1, x: j.x, y: j.y };
      return [{ hit, t: j.t, worth, dead: half(j.kept, DEAD) }];
    });
  });
  const best: number[] = [];
  const back: number[] = [];
  c.forEach((a, i) => {
    let v = 0;
    let from = -1;
    for (let k = i - 1; k >= 0; k--) {
      const b = c[k];
      const dt = a.t - b.t;
      if (dt < MIN_GAP) continue;
      const same = dt <= LONGEST && a.hit.side >= 0 && a.hit.side === b.hit.side;
      const u = best[k] - (dt > LONGEST ? b.dead : 0) - (same ? SAME_SIDE : 0);
      if (u > v) {
        v = u;
        from = k;
      }
      if (dt > 40 * LONGEST) break;
    }
    best.push(v + a.worth);
    back.push(from);
  });
  let end = -1;
  c.forEach((a, i) => {
    if (end < 0 || best[i] - a.dead > best[end] - c[end].dead) end = i;
  });
  const out: Hit[] = [];
  for (let i = end; i >= 0; i = back[i]) out.unshift(c[i].hit);
  return out;
}

/** Standing body height as a straight line of the feet's picture height, from many sightings (feet y, height). */
export function bodySize(seen: [y: number, h: number][]): (y: number) => number {
  if (seen.length < 10) return () => 200;
  let w = seen.map(() => 1);
  let a = 0;
  let b = 0;
  for (let round = 0; round < 10; round++) {
    const sw = w.reduce((s, v) => s + v, 0);
    const my = seen.reduce((s, [y], i) => s + w[i] * y, 0) / sw;
    const mh = seen.reduce((s, [, h], i) => s + w[i] * h, 0) / sw;
    const xy = seen.reduce((s, [y, h], i) => s + w[i] * (y - my) * (h - mh), 0);
    const xx = seen.reduce((s, [y], i) => s + w[i] * (y - my) ** 2, 0);
    a = xy / Math.max(1e-9, xx);
    b = mh - a * my;
    // people bending down or cut off count less
    w = seen.map(([y, h]) => 1 / (1 + ((h - a * y - b) / 30) ** 2));
  }
  return (y) => a * y + b;
}
