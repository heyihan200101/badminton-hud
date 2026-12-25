import type { CameraView } from '../types';
import type { Calib } from './calib';
import { COURT_L, COURT_W } from './court';
import { invert3, type Mat3 } from './homography';

/** Brightness, row by row. */
export interface Gray {
  w: number;
  h: number;
  d: Uint8Array | Uint8ClampedArray | Float32Array;
}

/** Width in which the caller delivers the pictures. */
export const SCAN_W = 960;

const SAME: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

const mul = (a: Mat3, b: Mat3): Mat3 => {
  const m = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c]));
  return m.map((v) => v / m[8]);
};

// ---------------------------------------------------------------- pictures

/** One size of a picture; pixel i covers i..i+1, so its centre lies at i + 0.5 */
interface Level {
  w: number;
  h: number;
  d: Float32Array;
}
const LEVELS = 4;

/** Slightly blurred copy: less noise, and reading between the pixels becomes exact enough. */
function smooth({ w, h, d }: Gray): Level {
  const row = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0, i = 0; y < h; y++)
    for (let x = 0; x < w; x++, i++) row[i] = (2 * d[i] + d[x ? i - 1 : i] + d[x < w - 1 ? i + 1 : i]) / 4;
  for (let y = 0, i = 0; y < h; y++) {
    const up = y ? -w : 0;
    const down = y < h - 1 ? w : 0;
    for (let x = 0; x < w; x++, i++) out[i] = (2 * row[i] + row[i + up] + row[i + down]) / 4;
  }
  return { w, h, d: out };
}

function half(a: Level): Level {
  const w = a.w >> 1;
  const h = a.h >> 1;
  const d = new Float32Array(w * h);
  for (let y = 0, i = 0; y < h; y++)
    for (let x = 0, j = 2 * y * a.w; x < w; x++, i++, j += 2) d[i] = (a.d[j] + a.d[j + 1] + a.d[j + a.w] + a.d[j + a.w + 1]) / 4;
  return { w, h, d };
}

function pyramid(g: Gray): Level[] {
  const out = [smooth(g)];
  while (out.length < LEVELS) out.push(half(out[out.length - 1]));
  return out;
}

// ---------------------------------------------------------------- patches

/** A small square of the reference picture that has something to hold on to: a corner or a piece of line. */
interface Patch {
  level: number;
  /** centre, px of the largest level */
  x: number;
  y: number;
  /** brightness, mean 0 and variance 1, and its slopes */
  t: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  /** how strongly it holds in x, both, y (sums of the slopes' products) */
  xx: number;
  xy: number;
  yy: number;
  /** holds in both directions */
  corner: boolean;
  floor: boolean;
}

/** half the side of a patch, and the side of the squares of which each gives its best patch, per level in px of the level */
const RADIUS = [7, 7, 6, 5];
const CELL = [22, 20, 14, 10];
/** weakest useful contrast: brightness steps per px */
const MIN_SLOPE = 1.2;

function pickPatches(l: Level, level: number, wanted: (x: number, y: number) => boolean, floor: (x: number, y: number) => boolean): Patch[] {
  const { w, h, d } = l;
  const R = RADIUS[level];
  const W = w + 1;
  // sums over rectangles in no time: running totals of the slopes' products
  const sums = [0, 1, 2].map(() => new Float64Array(W * (h + 1)));
  for (let y = 0; y < h; y++) {
    let a = 0;
    let b = 0;
    let c = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const gx = x && x < w - 1 ? (d[i + 1] - d[i - 1]) / 2 : 0;
      const gy = y && y < h - 1 ? (d[i + w] - d[i - w]) / 2 : 0;
      a += gx * gx;
      b += gx * gy;
      c += gy * gy;
      const j = (y + 1) * W + x + 1;
      sums[0][j] = sums[0][j - W] + a;
      sums[1][j] = sums[1][j - W] + b;
      sums[2][j] = sums[2][j - W] + c;
    }
  }
  const area = (2 * R + 1) ** 2;
  const s = 2 ** level;
  const out: Patch[] = [];
  const cell = CELL[level];
  for (let cy = R + 1; cy < h - R - 1; cy += cell)
    for (let cx = R + 1; cx < w - R - 1; cx += cell) {
      let best = 0;
      let at: number[] = [];
      for (let y = cy; y < Math.min(cy + cell, h - R - 1); y += 2)
        for (let x = cx; x < Math.min(cx + cell, w - R - 1); x += 2) {
          const [xx, xy, yy] = sums.map((q) => {
            const i = (y - R) * W + x - R;
            const j = (y + R + 1) * W + x - R;
            const n = 2 * R + 1;
            return (q[j + n] - q[j] - q[i + n] + q[i]) / area;
          });
          const spread = Math.hypot((xx - yy) / 2, xy);
          const strong = (xx + yy) / 2 + spread;
          const weak = (xx + yy) / 2 - spread;
          const score = weak + 0.05 * strong;
          if (score > best && strong > MIN_SLOPE ** 2 / 2 && wanted((x + 0.5) * s, (y + 0.5) * s)) {
            best = score;
            at = [x, y, weak > MIN_SLOPE ** 2 / 4 && weak > 0.06 * strong ? 1 : 0];
          }
        }
      if (best) out.push(cutPatch(l, level, at[0], at[1], !!at[2], floor((at[0] + 0.5) * s, (at[1] + 0.5) * s)));
    }
  return out;
}

function cutPatch({ w, d }: Level, level: number, x: number, y: number, corner: boolean, floor: boolean): Patch {
  const R = RADIUS[level];
  const n = 2 * R + 1;
  const [t, gx, gy] = [0, 1, 2].map(() => new Float32Array(n * n));
  let sum = 0;
  let sq = 0;
  for (let v = 0, k = 0; v < n; v++)
    for (let u = 0; u < n; u++, k++) {
      const i = (y + v - R) * w + x + u - R;
      t[k] = d[i];
      gx[k] = (d[i + 1] - d[i - 1]) / 2;
      gy[k] = (d[i + w] - d[i - w]) / 2;
      sum += d[i];
      sq += d[i] * d[i];
    }
  const mean = sum / t.length;
  const dev = Math.sqrt(Math.max(1e-6, sq / t.length - mean * mean));
  let [xx, xy, yy] = [0, 0, 0];
  for (let k = 0; k < t.length; k++) {
    t[k] = (t[k] - mean) / dev;
    gx[k] /= dev;
    gy[k] /= dev;
    xx += gx[k] * gx[k];
    xy += gx[k] * gy[k];
    yy += gy[k] * gy[k];
  }
  const s = 2 ** level;
  return { level, x: (x + 0.5) * s, y: (y + 0.5) * s, t, gx, gy, xx, xy, yy, corner, floor };
}

// ---------------------------------------------------------------- finding a patch again

/** Where a patch was found: shift (sx, sy) against the expected place, in px of the reference picture */
interface Match {
  x: number;
  y: number;
  sx: number;
  sy: number;
  /** likeness, 1 = the same */
  ncc: number;
  /** inverse covariance of the shift */
  xx: number;
  xy: number;
  yy: number;
  corner: boolean;
}

/** errors of a found place that have nothing to do with noise (lens, unevenness), px of the level */
const BLUNT = 0.06;
const STALE = 1.5;
const buf = new Float32Array(64 * 64);

/**
 * Looks for a patch in the picture around the place where H expects it, up to r px (of its level) away. The picture is
 * read through H, so a turned or zoomed picture looks like the reference. null = outside of the picture.
 */
function findPatch(cur: Level[], p: Patch, H: Mat3, r: number): Match | null {
  const { w, h, d } = cur[p.level];
  const s = 2 ** p.level;
  const R = RADIUS[p.level];
  const n = 2 * R + 1;
  const m = n + 2 * r;
  const z = H[6] * p.x + H[7] * p.y + H[8];
  if (!(z > 0.2)) return null;
  const X = (H[0] * p.x + H[1] * p.y + H[2]) / z;
  const Y = (H[3] * p.x + H[4] * p.y + H[5]) / z;
  // within such a small square H is the same as this straight map
  const a = (H[0] - X * H[6]) / z;
  const b = (H[1] - X * H[7]) / z;
  const c = (H[3] - Y * H[6]) / z;
  const e = (H[4] - Y * H[7]) / z;
  const reach = R + r;
  const x0 = X / s - 0.5 - (a + b) * reach;
  const y0 = Y / s - 0.5 - (c + e) * reach;
  const dx = Math.max(0, a * (m - 1)) + Math.max(0, b * (m - 1));
  const dy = Math.max(0, c * (m - 1)) + Math.max(0, e * (m - 1));
  const lx = x0 + Math.min(0, a * (m - 1)) + Math.min(0, b * (m - 1));
  const ly = y0 + Math.min(0, c * (m - 1)) + Math.min(0, e * (m - 1));
  if (!(lx >= 0 && ly >= 0 && x0 + dx < w - 1 && y0 + dy < h - 1)) return null;
  for (let v = 0, k = 0; v < m; v++)
    for (let u = 0; u < m; u++, k++) {
      const x = x0 + a * u + b * v;
      const y = y0 + c * u + e * v;
      const ix = x | 0;
      const iy = y | 0;
      const fx = x - ix;
      const fy = y - iy;
      const i = iy * w + ix;
      buf[k] = (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + w] * (1 - fx) + d[i + w + 1] * fx) * fy;
    }

  let ncc = -2;
  let [bu, bv, mean, dev] = [0, 0, 0, 0];
  const t = p.t;
  for (let v = 0; v <= 2 * r; v++)
    for (let u = 0; u <= 2 * r; u++) {
      let sum = 0;
      let sq = 0;
      let st = 0;
      for (let y = 0, k = 0; y < n; y++)
        for (let i = (v + y) * m + u, end = i + n; i < end; i++, k++) {
          const q = buf[i];
          sum += q;
          sq += q * q;
          st += q * t[k];
        }
      const sd = Math.sqrt(Math.max(0, sq / t.length - (sum / t.length) ** 2));
      const like = sd > 0.4 ? st / t.length / sd : 0;
      if (like > ncc) [ncc, bu, bv, mean, dev] = [like, u, v, sum / t.length, sd];
    }
  const lost: Match = { x: p.x, y: p.y, sx: 0, sy: 0, ncc, xx: 0, xy: 0, yy: 0, corner: p.corner };
  if (ncc < MIN_NCC) return lost;

  // the rest between the pixels: least squares with the slopes of the patch
  let gx = 0;
  let gy = 0;
  for (let y = 0, k = 0; y < n; y++)
    for (let i = (bv + y) * m + bu, end = i + n; i < end; i++, k++) {
      const q = (buf[i] - mean) / dev / ncc - t[k];
      gx -= p.gx[k] * q;
      gy -= p.gy[k] * q;
    }
  const soft = 0.002 * (p.xx + p.yy) + 0.01; // along a line there is no hold: stay
  const xx = p.xx + soft;
  const yy = p.yy + soft;
  const det = xx * yy - p.xy * p.xy;
  const sx = (gx * yy - gy * p.xy) / det;
  const sy = (gy * xx - gx * p.xy) / det;
  if (Math.hypot(sx, sy) > 1.5) return lost;
  // covariance = noise * inverse of the hold + BLUNT²; neighbouring pixels share their noise, hence the 4. A video keeps
  // faint things (seams of the floor) in an old place while the picture moves on: STALE brightness steps are not redrawn
  const noise = (4 * (1 - ncc * ncc)) / (ncc * ncc) + t.length * (STALE / dev) ** 2;
  const cxx = (noise * yy) / det + BLUNT ** 2;
  const cyy = (noise * xx) / det + BLUNT ** 2;
  const cxy = (-noise * p.xy) / det;
  const k = 1 / (cxx * cyy - cxy * cxy) / (s * s);
  return { ...lost, sx: (bu - r + sx) * s, sy: (bv - r + sy) * s, xx: cyy * k, xy: -cxy * k, yy: cxx * k };
}
const MIN_NCC = 0.6;

// ---------------------------------------------------------------- homography from many patches

const UNIT = SCAN_W / 2;

/** Solves the symmetric system M x = b (8 unknowns) in place; false = not solvable. */
function solve8(M: Float64Array, b: Float64Array): boolean {
  for (let c = 0; c < 8; c++) {
    let p = M[c * 9];
    for (let k = 0; k < c; k++) p -= M[c * 8 + k] ** 2;
    if (!(p > 1e-12)) return false;
    const l = Math.sqrt(p);
    M[c * 9] = l;
    for (let r = c + 1; r < 8; r++) {
      let v = M[r * 8 + c];
      for (let k = 0; k < c; k++) v -= M[r * 8 + k] * M[c * 8 + k];
      M[r * 8 + c] = v / l;
    }
  }
  for (let r = 0; r < 8; r++) {
    for (let k = 0; k < r; k++) b[r] -= M[r * 8 + k] * b[k];
    b[r] /= M[r * 9];
  }
  for (let r = 7; r >= 0; r--) {
    for (let k = r + 1; k < 8; k++) b[r] -= M[k * 8 + r] * b[k];
    b[r] /= M[r * 9];
  }
  return true;
}

/** Shift wanted at a place, with a fixed small weight: keeps parts without patches from running away */
interface Pull {
  x: number;
  y: number;
  sx: number;
  sy: number;
  k: number;
}

interface Fit {
  /** small correction: reference picture -> reference picture */
  D: Mat3;
  /** per match: 1 = fits, 0 = something else moved there */
  trust: Float64Array;
  /** expected error of the shift at a place, px */
  error: (x: number, y: number) => number;
}

/**
 * The homography close to the identity that explains the shifts best. Patches that disagree with the majority (people,
 * reflections, things at another depth) lose their weight step by step.
 */
function fit(ms: Match[], pulls: Pull[], cx: number, cy: number): Fit | null {
  const q = new Float64Array(8);
  const trust = new Float64Array(ms.length).fill(1);
  const off = new Float64Array(ms.length);
  const M = new Float64Array(64);
  const b = new Float64Array(8);
  const jx = new Float64Array(8);
  const jy = new Float64Array(8);
  const slopes = (x: number, y: number) => {
    jx[0] = jy[3] = x;
    jx[1] = jy[4] = y;
    jx[2] = jy[5] = 1;
    jx[6] = -x * x;
    jx[7] = jy[6] = -x * y;
    jy[7] = -y * y;
  };
  const add = (sx: number, sy: number, xx: number, xy: number, yy: number) => {
    for (let r = 0; r < 8; r++) {
      const ax = jx[r] * xx + jy[r] * xy;
      const ay = jx[r] * xy + jy[r] * yy;
      b[r] += ax * sx + ay * sy;
      for (let c = 0; c <= r; c++) M[r * 8 + c] += ax * jx[c] + ay * jy[c];
    }
  };
  const dot = (j: Float64Array) => j.reduce((s, v, i) => s + v * q[i], 0);
  const ROUNDS = 12;
  let scale = 1;
  for (let round = 0; round < ROUNDS; round++) {
    M.fill(0);
    b.fill(0);
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (!m.xx || !trust[i]) continue;
      slopes((m.x - cx) / UNIT, (m.y - cy) / UNIT);
      add(m.sx, m.sy, m.xx * trust[i], m.xy * trust[i], m.yy * trust[i]);
    }
    for (const p of pulls) {
      slopes((p.x - cx) / UNIT, (p.y - cy) / UNIT);
      add(p.sx, p.sy, p.k, 0, p.k);
    }
    for (let r = 0; r < 8; r++) M[r * 9] += 1e-6;
    if (!solve8(M, b)) return null;
    q.set(b);
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      slopes((m.x - cx) / UNIT, (m.y - cy) / UNIT);
      const ex = dot(jx) - m.sx;
      const ey = dot(jy) - m.sy;
      off[i] = m.xx ? Math.sqrt(Math.max(0, m.xx * ex * ex + 2 * m.xy * ex * ey + m.yy * ey * ey)) : Infinity;
    }
    scale = Math.max(1, 1.3 * median(off.filter((v) => v < Infinity)));
    // the first rounds only soften outliers (safe from any start), the later ones drop them
    for (let i = 0; i < ms.length; i++) {
      const v = off[i] / scale;
      trust[i] = round < 5 ? 1 / (1 + v) : v < 4.5 ? (1 - (v / 4.5) ** 2) ** 2 : 0;
    }
  }
  const k = 1 / UNIT;
  const N: Mat3 = [k, 0, -cx * k, 0, k, -cy * k, 0, 0, 1];
  const back: Mat3 = [UNIT, 0, cx, 0, UNIT, cy, 0, 0, 1];
  const D: Mat3 = [1 + q[0] * k, q[1] * k, q[2] * k, q[3] * k, 1 + q[4] * k, q[5] * k, q[6] * k, q[7] * k, 1];
  // M still holds the triangular half of the last solution: covariance of the shift = J M⁻¹ Jᵀ
  const spread = (j: Float64Array) => {
    let sum = 0;
    const v = [...j];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < r; c++) v[r] -= M[r * 8 + c] * v[c];
      v[r] /= M[r * 9];
      sum += v[r] ** 2;
    }
    return sum;
  };
  const error = (x: number, y: number) => {
    slopes((x - cx) / UNIT, (y - cy) / UNIT);
    return scale * Math.sqrt(spread(jx) + spread(jy));
  };
  return { D: mul(back, mul(D, N)), trust, error };
}

function median(a: ArrayLike<number>): number {
  const s = Float64Array.from(a).sort();
  const n = s.length;
  return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : 0;
}

// ---------------------------------------------------------------- pose of one picture

export interface Pose {
  /** reference picture -> this picture, px of the largest level, for the floor */
  H: Mat3;
  /** the same for the whole picture (mostly walls) */
  all: Mat3;
  /** share of the patches that were found where they should be */
  score: number;
  /** expected error on the floor, px of the largest level */
  error: number;
}

export class Matcher {
  private patches: Patch[][];
  private floor: Patch[];
  /** places on the floor for the pull towards the whole picture's movement */
  private spots: { x: number; y: number }[] = [];
  readonly w: number;
  readonly h: number;

  constructor(ref: Gray, isFloor: (x: number, y: number) => boolean) {
    this.w = ref.w;
    this.h = ref.h;
    const l = pyramid(ref);
    this.patches = l.map((q, i) => pickPatches(q, i, i ? () => true : isFloor, isFloor));
    this.floor = this.patches[1].filter((p) => p.floor);
    for (let y = 30; y < ref.h; y += 60) for (let x = 30; x < ref.w; x += 60) if (isFloor(x, y)) this.spots.push({ x, y });
  }

  private step(cur: Level[], ps: Patch[], H: Mat3, r: number, base?: Mat3): (Omit<Fit, 'D'> & { H: Mat3; ms: Match[] }) | null {
    const ms: Match[] = [];
    for (const p of ps) {
      const m = findPatch(cur, p, H, r);
      if (m) ms.push(m);
    }
    const f = fit(ms, base ? this.pulls(H, base) : [], this.w / 2, this.h / 2);
    return f && { ...f, H: mul(H, f.D), ms };
  }

  private pulls(H: Mat3, base: Mat3): Pull[] {
    const back = invert3(H);
    if (!back) return [];
    const M = mul(back, base);
    return this.spots.map(({ x, y }) => {
      const z = M[6] * x + M[7] * y + M[8];
      return { x, y, sx: (M[0] * x + M[1] * y + M[2]) / z - x, sy: (M[3] * x + M[4] * y + M[5]) / z - y, k: 1 / PULL ** 2 };
    });
  }

  private tryFrom(cur: Level[], H0: Mat3): { H: Mat3; score: number } | null {
    let H = H0;
    let got = null;
    for (const r of [3, 2]) {
      got = this.step(cur, this.patches[2], H, r);
      if (!got) return null;
      H = got.H;
    }
    return { H, score: share(got!.ms, got!.trust, this.patches[2].length) };
  }

  /** Where the camera of this picture stood. Guesses are tried first, the slow search over the whole picture comes last. */
  match(g: Gray, guesses: Mat3[]): Pose | null {
    const cur = pyramid(g);
    let best: { H: Mat3; score: number } | null = null;
    for (const H of guesses) {
      const t = this.tryFrom(cur, H);
      if (t && t.score > (best?.score ?? 0)) best = t;
      if (best && best.score > 0.5) break;
    }
    if (!best || best.score < 0.35) {
      const H = this.search(cur[LEVELS - 1]);
      const t = H && this.tryFrom(cur, H);
      if (t && t.score > (best?.score ?? 0)) best = t;
    }
    if (!best) return null;
    let all = best.H;
    let score = 0;
    for (const r of [2, 1]) {
      const s = this.step(cur, this.patches[1], all, r);
      if (!s) return null;
      all = s.H;
      score = share(s.ms, s.trust, this.patches[1].length);
    }
    if (score < 0.15) return null;
    let H = all;
    let error = Infinity;
    for (const [ps, r] of [[this.floor, 4], [this.floor, 1], [this.patches[0], 1], [this.patches[0], 0], [this.patches[0], 0]] as [Patch[], number][]) {
      const s = this.step(cur, ps, H, r, all);
      if (!s) break;
      H = s.H;
      error = this.spots.reduce((sum, q) => sum + s.error(q.x, q.y), 0) / Math.max(1, this.spots.length);
    }
    return { H, all, score, error };
  }

  /** Big shift between the smallest pictures: every corner patch votes, the pair that most others agree with wins. */
  private search(l: Level): Mat3 | null {
    const s = 2 ** (LEVELS - 1);
    const reach = Math.round(l.w * 0.22);
    const from: Match[] = [];
    for (const p of this.patches[LEVELS - 1]) if (p.corner) from.push(...sweep(l, p, reach, s));
    let best = 0;
    let H: Mat3 | null = null;
    for (let i = 0; i < from.length; i++)
      for (let j = i + 1; j < from.length; j++) {
        const [p, q] = [from[i], from[j]];
        const dx = q.x - p.x;
        const dy = q.y - p.y;
        const len = dx * dx + dy * dy;
        if (len < (this.w / 8) ** 2) continue;
        const ex = dx + q.sx - p.sx;
        const ey = dy + q.sy - p.sy;
        const a = (dx * ex + dy * ey) / len;
        const b = (dx * ey - dy * ex) / len;
        if (Math.abs(a - 1) > 0.2 || Math.abs(b) > 0.25) continue;
        const tx = p.x + p.sx - a * p.x + b * p.y;
        const ty = p.y + p.sy - b * p.x - a * p.y;
        let votes = 0;
        for (const m of from) {
          const e = Math.hypot(a * m.x - b * m.y + tx - m.x - m.sx, b * m.x + a * m.y + ty - m.y - m.sy) / s;
          if (e < 1.5) votes += m.ncc * (1 - (e / 1.5) ** 2);
        }
        if (votes > best) {
          best = votes;
          H = [a, -b, tx, b, a, ty, 0, 0, 1];
        }
      }
    return H;
  }
}

/** pull towards the whole picture's movement: as weak as a patch with an error of so many px */
const PULL = 12;

const share = (ms: Match[], trust: Float64Array, n: number) => ms.reduce((s, m, i) => s + (m.xx && trust[i] > 0.2 ? 1 : 0), 0) / Math.max(1, n);

/** Best place of a patch in a wide area of a small picture. */
function sweep({ w, h, d }: Level, p: Patch, reach: number, s: number): Match[] {
  const R = RADIUS[p.level];
  const n = 2 * R + 1;
  const px = Math.round(p.x / s - 0.5);
  const py = Math.round(p.y / s - 0.5);
  let best = MIN_NCC;
  let at: number[] | null = null;
  for (let y = Math.max(R, py - reach); y <= Math.min(h - 1 - R, py + reach); y++)
    for (let x = Math.max(R, px - reach); x <= Math.min(w - 1 - R, px + reach); x++) {
      let sum = 0;
      let sq = 0;
      let st = 0;
      for (let v = 0, k = 0; v < n; v++)
        for (let i = (y + v - R) * w + x - R, end = i + n; i < end; i++, k++) {
          sum += d[i];
          sq += d[i] * d[i];
          st += d[i] * p.t[k];
        }
      const sd = Math.sqrt(Math.max(0, sq / p.t.length - (sum / p.t.length) ** 2));
      const like = sd > 0.4 ? st / p.t.length / sd : 0;
      if (like > best) {
        best = like;
        at = [x - px, y - py];
      }
    }
  return at ? [{ x: p.x, y: p.y, sx: at[0] * s, sy: at[1] * s, ncc: best, xx: 1, xy: 0, yy: 1, corner: true }] : [];
}

/** Is this place of the picture the court floor, or the floor up to `margin` metres around? */
export function floorMask(calib: Calib, scale: number, margin = 2.5): (x: number, y: number) => boolean {
  const M = calib.Hinv;
  return (x, y) => {
    const z = M[6] * x * scale + M[7] * y * scale + M[8];
    if (Math.sign(z) !== calib.wSign) return false;
    const u = (M[0] * x * scale + M[1] * y * scale + M[2]) / z;
    const v = (M[3] * x * scale + M[4] * y * scale + M[5]) / z;
    return u > -margin && u < COURT_W + margin && v > -margin && v < COURT_L + margin;
  };
}

// ---------------------------------------------------------------- where the camera stood over the whole video

export interface ScanInput {
  /** picture of video frame f (slow) */
  get: (f: number) => Promise<Gray>;
  n: number;
  fps: number;
  /** frame whose picture the court points belong to */
  ref: number;
  /** size of the video; all H are in video px, not in px of the delivered pictures */
  width: number;
  height: number;
  /** calibration of the picture of frame ref: tells where the floor is */
  calib: Calib;
  onProgress: (done: number, total: number) => void;
  /** signal.reason is thrown when aborted */
  signal?: AbortSignal;
}

/** Moves smaller than this are not followed, and between two views no frame may be further off; px in a video 1920 wide */
const TOL = 1.5;
const TOL_LINE = 1;
/** most pictures looked at in the first pass and altogether */
const FIRST = 220;
const MOST = 600;
const STEP_S = 2;
/** the picture may be hidden for so long (somebody walks past the lens) without the view being given up */
const HIDDEN_S = 1.5;

/** Floor pose of one measured frame; null = nothing of the reference picture was found in it */
interface Sample {
  f: number;
  H: Mat3 | null;
  /** places where `spots` lie in this picture, x and y in turn, video px */
  at: Float64Array;
  error: number;
}

/** Measured frames i..j (indexes) with one common pose. */
interface Part {
  i: number;
  j: number;
  H: Mat3;
  at: Float64Array;
  error: number;
  weight: number;
}

const apart = (a: Float64Array, b: Float64Array) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt((2 * sum) / a.length);
};
const blend = (a: ArrayLike<number>, b: ArrayLike<number>, k: number) => Float64Array.from(a, (v, i) => v + (b[i] - v) * k);

/** Every pixel's middle value over several pictures of the same view: people and noise disappear. */
function middle(gs: Gray[]): Gray {
  const { w, h } = gs[0];
  const d = new Float32Array(w * h);
  const v = new Float32Array(gs.length);
  for (let i = 0; i < d.length; i++) {
    for (let k = 0; k < gs.length; k++) {
      const q = gs[k].d[i];
      let j = k;
      for (; j && v[j - 1] > q; j--) v[j] = v[j - 1];
      v[j] = q;
    }
    d[i] = (v[(gs.length - 1) >> 1] + v[gs.length >> 1]) / 2;
  }
  return { w, h, d };
}

/** Frames of the first pass. The steps are uneven on purpose: a swinging stand must not always be met at the same point. */
function firstFrames(n: number, fps: number, ref: number): number[] {
  const step = Math.max(1, n / FIRST, Math.min(STEP_S * fps, n / 20));
  const out = new Set([0, n - 1, ref]);
  for (let k = 1; k * step < n - 1; k++) out.add(Math.round((k + 0.5 * (((k * 0.618) % 1) - 0.5)) * step));
  return [...out].filter((f) => f >= 0 && f < n).sort((a, b) => a - b);
}

export async function findViews(o: ScanInput): Promise<CameraView[]> {
  const { n, fps, ref } = o;
  if (n < 2) return [];
  let done = 0;
  let shown = 0;
  const firsts = firstFrames(n, fps, ref);
  const total = firsts.length + 60;
  const picture = async (f: number) => {
    const g = await o.get(f);
    await new Promise((ok) => setTimeout(ok)); // lets the page draw, also when the pictures come at once
    o.signal?.throwIfAborted();
    // the second pass has no fixed length: it comes closer and closer to the end
    done++;
    const extra = Math.max(0, done - firsts.length);
    shown = Math.max(shown, Math.min(done, firsts.length) + Math.round((60 * extra) / (extra + 40)));
    o.onProgress(Math.min(shown, total - 1), total);
    return g;
  };

  const own = await picture(ref);
  const k = o.width / own.w;
  const px = o.width / 1920;
  const isFloor = floorMask(o.calib, k);
  const inCourt = floorMask(o.calib, k, 0.5);
  const spots: number[][] = [];
  for (const inside of [inCourt, () => true]) {
    if (spots.length >= 6) break;
    for (let y = 20; y < own.h; y += 40) for (let x = 20; x < own.w; x += 40) if (inside(x, y)) spots.push([x, y]);
  }
  const places = (H: Mat3) =>
    Float64Array.from(
      spots.flatMap(([x, y]) => {
        const z = H[6] * x + H[7] * y + H[8];
        return [((H[0] * x + H[1] * y + H[2]) / z) * k, ((H[3] * x + H[4] * y + H[5]) / z) * k];
      }),
    );
  const still = places(SAME);

  const matcher = await sharpReference();
  const samples = new Map<number, Sample>([[ref, { f: ref, H: SAME, at: still, error: 0 }]]);
  const measure = async (f: number, guesses: Mat3[]) => {
    const p = matcher.match(await picture(f), guesses);
    const at = p && places(p.H);
    const good = p && p.error * k < 6 * px && at!.every(Number.isFinite);
    const s: Sample = { f, H: good ? p.H : null, at: good ? at! : still, error: good ? p.error * k : Infinity };
    samples.set(f, s);
    return s;
  };
  /** poses worth trying first: the neighbours', then what was seen elsewhere in the video */
  const known: Mat3[] = [SAME];
  const learn = (s: Sample) => {
    if (s.H && known.length < 6 && known.every((H) => apart(places(H), s.at) > 60 * px)) known.push(s.H);
  };
  for (const list of [firsts.filter((f) => f > ref), firsts.filter((f) => f < ref).reverse()]) {
    let last: Mat3 = SAME;
    for (const f of list) {
      const s = await measure(f, [last, ...known.filter((H) => H !== last)]);
      learn(s);
      last = s.H ?? last;
    }
  }
  await divide();
  o.onProgress(total, total);
  return toViews();

  /** The picture the others are compared with: the middle of some pictures around frame ref in which nothing had moved. */
  async function sharpReference(): Promise<Matcher> {
    const first = new Matcher(own, isFloor);
    const same = [own];
    const step = Math.min(2 * fps, n / 10);
    for (const i of [1, -1, 2, -2, 3, -3, 4, -4]) {
      const f = Math.round(ref + i * step);
      if (f < 0 || f >= n || f === ref) continue;
      const g = await picture(f);
      const p = first.match(g, [SAME]);
      if (p && apart(places(p.H), still) < 0.7 * px) same.push(g);
    }
    return same.length < 4 ? first : new Matcher(middle(same), isFloor);
  }

  /** Looks closer between frames with different poses, until the movement between them is a straight line. */
  async function divide() {
    interface Gap {
      a: Sample;
      b: Sample;
      size: number;
      /** how many times in a row the middle lay where it was expected */
      calm: number;
      bent: boolean;
    }
    const gaps: Gap[] = [];
    /** bent: the movement was no straight line just before or after, so equal poses at both ends may hide a swing */
    const add = (a: Sample, b: Sample, calm: number, bent: boolean) => {
      if (b.f - a.f < 2 || (!a.H && !b.H)) return;
      if (!a.H || !b.H) {
        gaps.push({ a, b, size: 1e6, calm: 0, bent: false });
        return;
      }
      const size = apart(a.at, b.at);
      // a smooth start or stop leaves the line by a tenth of the way at most
      const straight = calm > 1 || (calm === 1 && size * 0.1 < TOL_LINE * px);
      const moved = size > Math.max(TOL * px, 3 * Math.hypot(a.error, b.error));
      if ((moved && !straight) || (bent && b.f - a.f > fps / 4)) gaps.push({ a, b, size, calm, bent });
    };
    const all = sorted();
    for (let i = 1; i < all.length; i++) add(all[i - 1], all[i], 0, false);
    while (gaps.length && done < MOST) {
      let at = 0;
      for (let i = 1; i < gaps.length; i++) if (gaps[i].size > gaps[at].size) at = i;
      const { a, b, calm, bent } = gaps.splice(at, 1)[0];
      const f = (a.f + b.f) >> 1;
      const t = (f - a.f) / (b.f - a.f);
      const guesses = [a.H && b.H && [...blend(a.H, b.H, t)], a.H, b.H, SAME].filter((H) => H !== null);
      const m = await measure(f, guesses);
      const line = a.H && b.H && m.H && apart(m.at, blend(a.at, b.at, t)) < Math.max(TOL_LINE * px, 3 * m.error);
      // one middle on the line can be chance when the camera swings: only the second one ends the search
      const doubt = !line || (bent && !calm);
      add(a, m, line ? calm + 1 : 0, doubt);
      add(m, b, line ? calm + 1 : 0, doubt);
    }
  }

  function sorted(): Sample[] {
    return [...samples.values()].sort((a, b) => a.f - b.f);
  }

  function toViews(): CameraView[] {
    const parts: (Part & { lost?: boolean })[] = [];
    const list = sorted();
    // stretches without any pose; short ones are left out, the line between their neighbours is better than nothing
    const kept: Sample[] = [];
    for (let i = 0; i < list.length; ) {
      let j = i;
      while (j + 1 < list.length && !list[j + 1].H === !list[i].H) j++;
      if (list[i].H || list[j].f - list[i].f >= HIDDEN_S * fps) kept.push(...list.slice(i, j + 1));
      i = j + 1;
    }
    for (let i = 0; i < kept.length; ) {
      let j = i;
      while (j + 1 < kept.length && !kept[j + 1].H === !kept[i].H) j++;
      if (kept[i].H) parts.push(...steadyParts(kept, i, j));
      else {
        const near = parts[parts.length - 1];
        parts.push({ i, j, H: near ? near.H : (kept[j + 1]?.H ?? SAME), at: still, error: 0, weight: 0, lost: true });
      }
      i = j + 1;
    }
    const views = parts.map((p, i): CameraView => {
      const a = i ? kept[p.i].f : 0;
      const b = i < parts.length - 1 ? kept[p.j].f : n - 1;
      return { a, b, H: inVideoPx(p.H), ...(p.lost && { lost: true }) };
    });
    return views.length > 1 ? views : [];
  }

  function inVideoPx(H: Mat3): Mat3 {
    return H === SAME ? [...SAME] : [H[0], H[1], H[2] * k, H[3], H[4], H[5] * k, H[6] / k, H[7] / k, 1];
  }

  /** Joins the measured frames i..j to views: first those with the same pose, then drops what lies on a line anyway. */
  function steadyParts(list: Sample[], i: number, j: number): Part[] {
    const span = (q: number) => (list[Math.min(j, q + 1)].f - list[Math.max(i, q - 1)].f) / 2;
    const parts: Part[] = [];
    for (let q = i; q <= j; q++) parts.push({ i: q, j: q, H: list[q].H!, at: list[q].at, error: list[q].error, weight: Math.max(0.5, span(q)) });
    const isRef = (p: Part) => list[p.i].f <= ref && ref <= list[p.j].f;
    for (;;) {
      let best = 1;
      let at = -1;
      for (let q = 1; q < parts.length; q++) {
        const [a, b] = [parts[q - 1], parts[q]];
        // the first and the last frame count too: a steady part must not creep into the start of a movement
        const mean = isRef(a) || isRef(b) ? still : blend(a.at, b.at, b.weight / (a.weight + b.weight));
        const off = Math.max(apart(a.at, b.at), apart(mean, list[a.i].at), apart(mean, list[b.j].at));
        const d = off / Math.max(TOL * px, 3 * Math.hypot(a.error, b.error));
        if (d < best) [best, at] = [d, q];
      }
      if (at < 0) break;
      const [a, b] = [parts[at - 1], parts[at]];
      const weight = a.weight + b.weight;
      const t = b.weight / weight;
      // the court points were set in the picture of frame ref: its view is not averaged
      const fixed = isRef(a) ? a : isRef(b) ? b : null;
      parts.splice(at - 1, 2, {
        i: a.i,
        j: b.j,
        H: fixed ? SAME : [...blend(a.H, b.H, t)],
        at: fixed ? still : blend(a.at, b.at, t),
        error: Math.hypot(a.error * (1 - t), b.error * t),
        weight,
      });
    }
    /** largest error of the measured frames between two parts when the camera moves in a straight line there */
    const offLine = (a: Part, b: Part) => {
      let most = 0;
      const [fa, fb] = [list[a.j].f, list[b.i].f];
      for (let q = a.j + 1; q < b.i; q++) {
        const d = apart(list[q].at, blend(a.at, b.at, (list[q].f - fa) / (fb - fa)));
        most = Math.max(most, d / Math.max(TOL_LINE * px, 3 * list[q].error));
      }
      return most;
    };
    for (;;) {
      let best = 1;
      let at = -1;
      for (let q = 1; q < parts.length - 1; q++) {
        if (isRef(parts[q])) continue;
        const d = offLine(parts[q - 1], parts[q + 1]);
        if (d < best) [best, at] = [d, q];
      }
      if (at < 0) return parts;
      parts.splice(at, 1);
    }
  }
}
