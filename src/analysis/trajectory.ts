import type { Pt } from '../types';
import type { Camera } from '../calibration/camera';

/**
 * The flight of the shuttle in space, from one camera.
 *
 * One picture doesn't tell how far away the shuttle is. But a shuttle always falls and slows down in the same way
 * (gravity and air drag are known), so only one real flight fits what the picture shows from hit to hit. It is
 * searched for by least squares: 6 unknowns (place and velocity at the hit) against two numbers per frame, with the
 * places of the two players as a hint.
 */

const G = 9.81;
/** aerodynamic length of a feather shuttle (terminal velocity² / g), metres */
export const DRAG_L = 4.6;
/** no shot is faster (m/s) */
const MAX_V = 130;
/** error of a shuttle position, px of a picture 1920 wide */
const SIGMA = 5;
/** points further off than CUT · SIGMA count less and less */
const CUT = 3;

/** The shuttle in the picture, f frames after the hit. Each point has its own camera: it may be knocked in mid-flight. */
export interface Seen extends Pt {
  f: number;
  camera: Camera;
}

/** Where a flight begins or ends, and the usual errors (m) of the place on the floor and of the height. */
export interface Hint {
  pos: Pt | null;
  off: number;
  z: number;
  offZ: number;
}

export interface Trajectory {
  /** place at the hit: court metres and height */
  start: [number, number, number];
  /** velocity at the hit, m/s */
  v: [number, number, number];
  /** x, y, z, speed (m/s) for every frame of the flight */
  at: Float64Array;
  /** share of the seen points that lie on it */
  fits: number;
  /** how badly it fits altogether, the hints included (squares of errors in units of the usual error) */
  cost: number;
}

type State = Float64Array;

/** Flies on for dt seconds (Runge-Kutta). Called very often: no arrays inside. */
function fly(s: State, dt: number) {
  // the faster, the harder it brakes
  const steps = Math.ceil((dt * (Math.hypot(s[3], s[4], s[5]) + 5)) / (0.25 * DRAG_L));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    const vx = s[3];
    const vy = s[4];
    const vz = s[5];
    const d1 = -Math.sqrt(vx * vx + vy * vy + vz * vz) / DRAG_L;
    const ax1 = d1 * vx;
    const ay1 = d1 * vy;
    const az1 = d1 * vz - G;
    const vx2 = vx + (h / 2) * ax1;
    const vy2 = vy + (h / 2) * ay1;
    const vz2 = vz + (h / 2) * az1;
    const d2 = -Math.sqrt(vx2 * vx2 + vy2 * vy2 + vz2 * vz2) / DRAG_L;
    const ax2 = d2 * vx2;
    const ay2 = d2 * vy2;
    const az2 = d2 * vz2 - G;
    const vx3 = vx + (h / 2) * ax2;
    const vy3 = vy + (h / 2) * ay2;
    const vz3 = vz + (h / 2) * az2;
    const d3 = -Math.sqrt(vx3 * vx3 + vy3 * vy3 + vz3 * vz3) / DRAG_L;
    const ax3 = d3 * vx3;
    const ay3 = d3 * vy3;
    const az3 = d3 * vz3 - G;
    const vx4 = vx + h * ax3;
    const vy4 = vy + h * ay3;
    const vz4 = vz + h * az3;
    const d4 = -Math.sqrt(vx4 * vx4 + vy4 * vy4 + vz4 * vz4) / DRAG_L;
    s[0] += (h / 6) * (vx + 2 * vx2 + 2 * vx3 + vx4);
    s[1] += (h / 6) * (vy + 2 * vy2 + 2 * vy3 + vy4);
    s[2] += (h / 6) * (vz + 2 * vz2 + 2 * vz3 + vz4);
    s[3] += (h / 6) * (ax1 + 2 * ax2 + 2 * ax3 + d4 * vx4);
    s[4] += (h / 6) * (ay1 + 2 * ay2 + 2 * ay3 + d4 * vy4);
    s[5] += (h / 6) * (az1 + 2 * az2 + 2 * az3 + d4 * vz4 - G);
  }
}

/** Positions for every frame 0..n (x, y, z, speed). */
function path(p: ArrayLike<number>, n: number, fps: number): Float64Array {
  const out = new Float64Array(4 * (n + 1));
  const s = Float64Array.from(p);
  for (let f = 0; f <= n; f++) {
    if (f) fly(s, 1 / fps);
    out[4 * f] = s[0];
    out[4 * f + 1] = s[1];
    out[4 * f + 2] = s[2];
    out[4 * f + 3] = Math.hypot(s[3], s[4], s[5]);
  }
  return out;
}

/** Solves the n×n system in place (Gauss, positive diagonal). */
function solve(a: Float64Array, b: Float64Array, n: number): boolean {
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[n * r + i]) > Math.abs(a[n * p + i])) p = r;
    if (!(Math.abs(a[n * p + i]) > 1e-12)) return false;
    if (p !== i) {
      for (let k = 0; k < n; k++) [a[n * i + k], a[n * p + k]] = [a[n * p + k], a[n * i + k]];
      [b[i], b[p]] = [b[p], b[i]];
    }
    for (let r = i + 1; r < n; r++) {
      const m = a[n * r + i] / a[n * i + i];
      for (let k = i; k < n; k++) a[n * r + k] -= m * a[n * i + k];
      b[r] -= m * b[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) b[i] -= a[n * i + k] * b[k];
    b[i] /= a[n * i + i];
  }
  return true;
}

/**
 * Finds the flight through the seen points that lasts n frames.
 * `scale` = picture width / 1920; `to` = null: it doesn't end at a racket; `near` = an earlier result to improve.
 */
export function fitTrajectory(
  seen: Seen[],
  n: number,
  fps: number,
  scale: number,
  from: Hint,
  to: Hint | null,
  near?: Trajectory | null,
): Trajectory | null {
  if (seen.length < 4 || n < 3) return null;
  const T = n / fps;
  const m = 2 * seen.length + 7;
  const sig = SIGMA * scale;

  /** errors in units of their usual size; the first 2·seen.length are the points in the picture */
  const errors = (p: ArrayLike<number>, out: Float64Array) => {
    const q = path(p, n, fps);
    seen.forEach((o, i) => {
      const c = o.camera(q[4 * o.f], q[4 * o.f + 1], q[4 * o.f + 2]);
      const bad = !Number.isFinite(c.x);
      out[2 * i] = bad ? 1e3 : (c.x - o.x) / sig;
      out[2 * i + 1] = bad ? 1e3 : (c.y - o.y) / sig;
    });
    const k = 2 * seen.length;
    const e = 4 * n;
    out[k] = from.pos ? (p[0] - from.pos.x) / from.off : 0;
    out[k + 1] = from.pos ? (p[1] - from.pos.y) / from.off : 0;
    out[k + 2] = (p[2] - from.z) / from.offZ;
    out[k + 3] = to?.pos ? (q[e] - to.pos.x) / to.off : 0;
    out[k + 4] = to?.pos ? (q[e + 1] - to.pos.y) / to.off : 0;
    out[k + 5] = to ? (q[e + 2] - to.z) / to.offZ : Math.min(0, q[e + 2]) / 0.2;
    out[k + 6] = Math.max(0, Math.hypot(p[3], p[4], p[5]) - MAX_V) / 5;
  };
  const weigh = (r: Float64Array, w: Float64Array) => {
    let cost = 0;
    for (let i = 0; i < m; i++) {
      if (i < 2 * seen.length) {
        if (i % 2) continue;
        const r2 = (r[i] ** 2 + r[i + 1] ** 2) / CUT ** 2;
        w[i] = w[i + 1] = 1 / (1 + r2) ** 2;
        cost += (CUT ** 2 * r2) / (1 + r2);
      } else {
        w[i] = 1;
        cost += r[i] ** 2;
      }
    }
    return cost;
  };

  const r = new Float64Array(m);
  const r1 = new Float64Array(m);
  const w = new Float64Array(m);
  const w1 = new Float64Array(m);
  const J = Array.from({ length: 6 }, () => new Float64Array(m));
  const STEP = [0.01, 0.01, 0.01, 0.05, 0.05, 0.05];

  const search = (p: Float64Array, rounds: number): number => {
    errors(p, r);
    let cost = weigh(r, w);
    let damp = 0.01;
    for (let round = 0; round < rounds; round++) {
      for (let j = 0; j < 6; j++) {
        const q = Float64Array.from(p);
        q[j] += STEP[j];
        errors(q, J[j]);
        for (let i = 0; i < m; i++) J[j][i] = (J[j][i] - r[i]) / STEP[j];
      }
      const A0 = new Float64Array(36);
      const b0 = new Float64Array(6);
      for (let j = 0; j < 6; j++) {
        for (let i = 0; i < m; i++) b0[j] -= w[i] * J[j][i] * r[i];
        for (let k = 0; k <= j; k++) {
          let v = 0;
          for (let i = 0; i < m; i++) v += w[i] * J[j][i] * J[k][i];
          A0[6 * j + k] = A0[6 * k + j] = v;
        }
      }
      let better = false;
      for (let t = 0; t < 6 && !better; t++) {
        const A = Float64Array.from(A0);
        const b = Float64Array.from(b0);
        for (let j = 0; j < 6; j++) A[7 * j] *= 1 + damp;
        if (!solve(A, b, 6)) break;
        const q = p.map((v, j) => v + b[j]);
        errors(q, r1);
        const c = weigh(r1, w1);
        if (c < cost) {
          better = true;
          const gain = cost - c;
          cost = c;
          p.set(q);
          r.set(r1);
          w.set(w1);
          damp = Math.max(1e-6, damp / 5);
          if (gain < 1e-3) return cost;
        } else damp *= 6;
      }
      if (!better) break;
    }
    return cost;
  };

  let best: Float64Array | null = near ? Float64Array.from([...near.start, ...near.v]) : null;
  if (!best) {
    // start from a few heights and rises; the horizontal speed follows from the two players
    const A = from.pos ?? to?.pos;
    if (!A) return null;
    const B = to?.pos ?? A;
    const D = Math.hypot(B.x - A.x, B.y - A.y);
    const vh = D > 0.01 ? (DRAG_L * (Math.exp(D / DRAG_L) - 1)) / T / D : 0;
    let low = Infinity;
    for (const [z, up] of [[0.8, 1], [2.3, 0], [2.4, -1]]) {
      const p = Float64Array.from([A.x, A.y, z, vh * (B.x - A.x), vh * (B.y - A.y), up > 0 ? 0.9 * G * T : up * 12]);
      const cost = search(p, 6);
      if (cost < low) {
        low = cost;
        best = p;
      }
    }
  }
  if (!best) return null;
  const cost = search(best, 40);
  errors(best, r);
  let good = 0;
  for (let i = 0; i < seen.length; i++) if (Math.hypot(r[2 * i], r[2 * i + 1]) < CUT) good++;
  return { start: [best[0], best[1], best[2]], v: [best[3], best[4], best[5]], at: path(best, n, fps), fits: good / seen.length, cost };
}

/** Where the flight goes on to the floor, whatever stopped it: place (m) and height above the net (NaN = not crossed). */
export function landing(tr: Trajectory, netY: number): { x: number; y: number; over: number } {
  const s = Float64Array.from([...tr.start, ...tr.v]);
  let over = NaN;
  for (let i = 0; i < 400 && s[2] > 0; i++) {
    const y = s[1];
    fly(s, 0.02);
    if ((y - netY) * (s[1] - netY) <= 0 && Number.isNaN(over)) over = s[2];
  }
  return { x: s[0], y: s[1], over };
}
