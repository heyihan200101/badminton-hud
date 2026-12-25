import type { Key, Pt, ShotType } from '../types';
import { pxPerMeter, toCourt, toImg, type Calib } from '../calibration/calib';
import { cameraOf, type Camera } from '../calibration/camera';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import type { Court } from '../calibration/moves';
import type { FrameSize } from './derive';
import { jolted, smooth1 } from './interp';
import { look, nameShot, type ShotLook } from './shots';
import { DRAG_L, fitTrajectory, type Hint, type Seen, type Trajectory } from './trajectory';

/**
 * Shuttle speed from one camera.
 *
 * The shuttle is in the air, so it can't simply be mapped onto the floor (with a low camera it is
 * above the horizon most of the time, where no floor position exists). Instead each flight is tied
 * to the players: it starts where one player hits it and ends where the next one does.
 *
 * From a marked hit on, the whole flight is worked out in space (trajectory.ts). Where that isn't possible, the
 * ground distance and the flight time give the speed, and air drag its profile in between: the part of the motion
 * across the picture is measured directly, the part towards/away from the camera comes from this model.
 */

const MAX_MS = 139; // 500 km/h
/** a flight in space counts when this share of the seen points lies on it, and the hit was at a possible height (m) */
const FITS = 0.55;
/** otherwise (a hit was missed, the shuttle bounced) only its beginning is taken: these shares of the time */
const BEGINNINGS = [0.7, 0.5, 0.35, 0.25];
const BEGINNING_FITS = 0.8;
/** Two team mates could have hit it: how much better (squares of errors) the flight must fit the other one. */
const OTHER = 6;
/** ... and on top of that for every body height that the shuttle is further from them in the picture */
const FURTHER = 20;
/** body heights from the shuttle that a racket can still reach */
const POSSIBLE = 1.2;
/** a flight belongs to a hit when it passes the marked point within this distance, px of a picture 1920 wide */
const NEAR_HIT = 30;
const LOWEST = -0.1;
const HIGHEST = 3.4;
/** m/s: a shot that comes out faster than this has a wrong path */
const FASTEST = 110;
/** no flight takes longer (s): what comes after isn't the same rally */
const LONGEST_S = 3;
/** extra cost of two consecutive hits from the same side of the net, in body heights */
const SAME_SIDE_COST = 0.7;
/** a path that starts/ends further than this from every player (body heights) does so in mid-air */
const REACH = 0.6;

interface PlayerTrack {
  img: Float32Array;
  h: Float32Array;
  court: Float32Array;
}

/** A possible ground position below the shuttle at the start/end of a flight. */
interface Anchor {
  pos: Pt | null;
  side: number;
  cost: number;
  /** index, -1 = nobody */
  player: number;
}

/** One marked shot. */
export interface Shot {
  f: number;
  /** player index, -1 = unknown */
  player: number;
  /** null = can't tell */
  type: ShotType | null;
  /** km/h right after the hit, NaN = can't tell */
  speed: number;
  /** what the type was judged by */
  look: ShotLook | null;
}

const inCourt = (p: Pt, m: number) => p.x >= -m && p.x <= COURT_W + m && p.y >= -m && p.y <= COURT_L + m;
const sideOf = (p: Pt) => Math.sign(p.y - NET_Y);

function anchorsAt(f: number, isHit: boolean, img: Float32Array, players: PlayerTrack[], calib: Calib | null, by?: number): Anchor[] {
  const onFloor = (p: Pt): Pt => (calib ? toCourt(calib, p) : { x: NaN, y: NaN });
  const sx = img[2 * f];
  const sy = img[2 * f + 1];
  const out: Anchor[] = [];
  for (const [player, pl] of players.entries()) {
    if (by !== undefined && player !== by) continue;
    const fx = pl.img[2 * f];
    const fy = pl.img[2 * f + 1];
    const h = pl.h[f];
    const court = { x: pl.court[2 * f], y: pl.court[2 * f + 1] };
    if (!Number.isFinite(fx) || !Number.isFinite(court.x) || !(h > 0)) continue;
    // distance from the shuttle to the player's reach (knee to racket above the head)
    const top = fy - 1.35 * h;
    const bottom = fy - 0.3 * h;
    const cost = Math.hypot(sx - fx, sy - Math.max(top, Math.min(bottom, sy))) / h;
    if (!isHit && cost > REACH) continue;
    // the contact point is beside the player, at the same depth
    const reach = 0.6 * h;
    const beside = onFloor({ x: fx + Math.max(-reach, Math.min(reach, sx - fx)), y: fy });
    const ok = Number.isFinite(beside.x) && Math.hypot(beside.x - court.x, beside.y - court.y) < 2;
    out.push({ pos: ok ? beside : court, side: sideOf(court), cost, player });
  }
  if (!isHit) {
    const floor = onFloor({ x: sx, y: sy });
    if (Number.isFinite(floor.x) && inCourt(floor, 1)) out.push({ pos: floor, side: sideOf(floor), cost: REACH, player: -1 });
  }
  if (!isHit || !out.length) out.push({ pos: null, side: 0, cost: REACH + 0.2, player: -1 });
  return out;
}

/** Pick one anchor per flight boundary: close to the shuttle, and alternating between the sides. */
function chooseAnchors(options: Anchor[][]): Anchor[] {
  let score = options[0].map((a) => a.cost);
  const back: number[][] = [];
  for (let k = 1; k < options.length; k++) {
    const from: number[] = [];
    score = options[k].map((b, j) => {
      let best = Infinity;
      options[k - 1].forEach((a, i) => {
        const c = score[i] + (a.side !== 0 && a.side === b.side ? SAME_SIDE_COST : 0);
        if (c < best) {
          best = c;
          from[j] = i;
        }
      });
      return best + b.cost;
    });
    back.push(from);
  }
  let j = score.indexOf(Math.min(...score));
  const picked = [options[options.length - 1][j]];
  for (let k = options.length - 1; k > 0; k--) {
    j = back[k - 1][j];
    picked.unshift(options[k - 1][j]);
  }
  return picked;
}

export interface Flight {
  /** km/h, NaN where there is no shuttle path */
  speed: Float32Array;
  /** estimated ground position below the shuttle (court metres), interleaved */
  ground: Float32Array;
  shots: Shot[];
}

/** a flight from hit to hit (or to the end of the path) */
interface Leg {
  a: number;
  b: number;
  from: Anchor;
  to: Anchor;
  toHit: boolean;
  tr: Trajectory | null;
  /** frames that tr covers */
  len: number;
}

/** The camera of a calibration, with a number that stands for it: equal calibrations get the same one. */
interface Eye {
  camera: Camera | null;
  id: number;
  size: string;
}
// a slowly moving camera has another calibration in every frame, so it is worth remembering them
const eyes = new WeakMap<Calib, Eye>();
const equal = new Map<string, Eye>();
let eyeCount = 0;
function eyeOf(calib: Calib, { w, h }: FrameSize): Eye {
  const size = `${w}x${h}`;
  let eye = eyes.get(calib);
  if (eye?.size === size) return eye;
  const key = `${calib.H.join()} ${size}`;
  eye = equal.get(key) ?? { camera: cameraOf(calib, w, h), id: eyeCount++, size };
  equal.set(key, eye);
  eyes.set(calib, eye);
  return eye;
}

/** Results of earlier calls: while the user edits one shot, all others stay the same. `by` = the cameras that saw it. */
const known = new Map<string, Trajectory | null>();
function fit(by: string, ...args: Parameters<typeof fitTrajectory>): Trajectory | null {
  const [seen, n, fps, scale, from, to, near] = args;
  const id = [
    by,
    n,
    fps,
    scale,
    ...[from, to].map((h) => (h ? [h.pos?.x, h.pos?.y, h.off, h.z, h.offZ].join() : '')),
    near ? near.start.concat(near.v).join() : '',
    seen.map((o) => `${o.f},${o.x},${o.y}`).join(),
  ].join(';');
  let tr = known.get(id);
  if (tr === undefined) {
    tr = fitTrajectory(...args);
    if (known.size > 5000) {
      known.clear();
      equal.clear();
    }
    known.set(id, tr);
  }
  return tr;
}

/** img = smoothed path; ends = frames where a rally ends; size = of the picture; quick = leave out the flights in space. */
export function shuttleFlight(
  img: Float32Array,
  keys: Key[],
  players: PlayerTrack[],
  court: Court,
  fps: number,
  ends: number[],
  size: FrameSize,
  quick: boolean,
): Flight {
  const n = img.length / 2;
  const speed = new Float32Array(n).fill(NaN);
  const ground = new Float32Array(n * 2).fill(NaN);
  const hits = new Map(keys.filter((k) => k.hit && !k.hidden).map((k) => [k.f, k]));
  const shots: Shot[] = [];
  /** what is known about a shot without its flight: only what the user chose */
  const plain = (f: number, player: number): Shot => ({ f, player: hits.get(f)!.by ?? player, type: hits.get(f)!.shot ?? null, speed: NaN, look: null });
  if (!court.base) return { speed, ground, shots: [...hits.keys()].map((f) => plain(f, -1)) };
  const stops = new Set(ends.filter((f) => !hits.has(f)));
  const legs: Leg[] = [];

  for (let r0 = 0; r0 < n; r0++) {
    if (Number.isNaN(img[2 * r0])) continue;
    let r1 = r0;
    while (r1 + 1 < n && !Number.isNaN(img[2 * r1 + 2])) r1++;

    // one unbroken path: split it into flights at the marked hits
    const bounds = [r0];
    for (let f = r0 + 1; f < r1; f++) if (hits.has(f) || stops.has(f)) bounds.push(f);
    if (r1 > r0) bounds.push(r1);
    const anchors = chooseAnchors(bounds.map((f) => anchorsAt(f, hits.has(f), img, players, court.at(f), hits.get(f)?.by)));
    for (let k = 1; k < bounds.length; k++) {
      flight(bounds[k - 1], bounds[k], anchors[k - 1].pos, anchors[k].pos);
      if (hits.has(bounds[k - 1])) legs.push({ a: bounds[k - 1], b: bounds[k], from: anchors[k - 1], to: anchors[k], toHit: hits.has(bounds[k]), tr: null, len: 0 });
    }
    r0 = r1;
  }
  if (!quick) inSpace();
  for (const l of legs) shots.push(named(l));
  // hits at the very end of a path
  const listed = new Set(shots.map((s) => s.f));
  for (const f of hits.keys()) if (!listed.has(f)) shots.push(plain(f, -1));
  shots.sort((p, q) => p.f - q.f);
  return { speed, ground, shots };

  function named(l: Leg): Shot {
    const shot = plain(l.a, l.from.player);
    if (!l.tr) return shot;
    const before = legs[legs.indexOf(l) - 1];
    const first = !before || l.a - before.a > LONGEST_S * fps || ends.some((f) => f > before.a && f <= l.a);
    shot.speed = l.tr.at[3] * 3.6;
    shot.look = look(l.tr, l.from.side);
    shot.type ??= nameShot(shot.look, first);
    return shot;
  }

  /** Works out all flights in space. */
  function inSpace() {
    const eyeAt = (f: number) => {
      const calib = court.at(f);
      return calib && eyeOf(calib, size);
    };
    // the points themselves: smoothing would take the speed off right after the hit
    const seen = legs.map(() => [] as Seen[]);
    /** the cameras that saw a flight, each with the frame it begins at */
    const seenBy = legs.map(() => '');
    let i = 0;
    for (const k of keys) {
      if (k.hidden) continue;
      while (i < legs.length && legs[i].b < k.f) i++;
      const eye = eyeAt(k.f);
      if (!eye?.camera || jolted(court, k, size.w)) continue;
      for (let j = i; j < legs.length && legs[j].a <= k.f; j++) {
        const f = k.f - legs[j].a;
        if (seen[j].at(-1)?.camera !== eye.camera) seenBy[j] += `${f}:${eye.id} `;
        seen[j].push({ f, x: k.x, y: k.y, camera: eye.camera });
      }
    }
    const scale = size.w / 1920;
    const solve = (j: number, len: number, from: Hint, to: Hint | null, near?: Trajectory) =>
      fit(seenBy[j], seen[j].filter((o) => o.f <= len), len, fps, scale, from, to, near);
    const fine = (tr: Trajectory | null, least = FITS) => !!tr && tr.fits >= least && tr.start[2] > LOWEST && tr.start[2] < HIGHEST && tr.at[3] < FASTEST;
    // a racket reaches from the floor to almost 3 m
    const hint = (p: Anchor): Hint => ({ pos: p.pos, off: 0.5, z: 1.5, offZ: 0.8 });
    legs.forEach((l, j) => {
      l.len = Math.min(l.b - l.a, Math.round(LONGEST_S * fps));
      const whole = l.b - l.a === l.len;
      l.tr = solve(j, l.len, hint(l.from), whole && l.toHit ? hint(l.to) : null);
      if (fine(l.tr, whole && l.toHit ? FITS : BEGINNING_FITS)) return;
      for (const share of BEGINNINGS) {
        const len = Math.round(l.len * share);
        const tr = solve(j, len, hint(l.from), null);
        if (!fine(tr, BEGINNING_FITS)) continue;
        l.tr = tr;
        l.len = len;
        return;
      }
      if (!fine(l.tr)) l.tr = null;
    });

    // in the picture a team mate may be closer to the shuttle than the hitter: see whom the flights before and after fit
    legs.forEach((l, j) => {
      const options = anchorsAt(l.a, true, img, players, court.at(l.a), hits.get(l.a)!.by).filter((o) => o.player >= 0 && o.side === l.from.side && o.cost < POSSIBLE);
      const now = options.find((o) => o.player === l.from.player);
      if (!l.tr || !now || options.length < 2) return;
      const p = legs[j - 1]?.tr && legs[j - 1].a + legs[j - 1].len === l.a ? legs[j - 1] : null;
      const end = l.a + l.len === l.b && l.toHit ? hint(l.to) : null;
      const tried = options.map((o) => {
        const same = o === now;
        const after = same ? l.tr : solve(j, l.len, hint(o), end);
        const before = p && (same ? p.tr : solve(j - 1, p.len, hint(p.from), hint(o)));
        return { o, after, before, cost: (after?.cost ?? Infinity) + (p ? (before?.cost ?? Infinity) : 0) + FURTHER * o.cost + (same ? 0 : OTHER) };
      });
      const best = tried.reduce((x, y) => (y.cost < x.cost ? y : x));
      if (best.o === now) return;
      l.from = best.o;
      l.tr = best.after;
      if (!p) return;
      p.to = best.o;
      p.tr = best.before;
    });

    // two flights meet at the racket in one point: work them out again with the point in between
    for (let round = 0; round < 2; round++) {
      /** where the flight passes the hit it begins with (or ends with), null when it misses the marked point */
      const passes = (l: Leg | undefined, f: number): number[] | null => {
        if (!l?.tr || (f !== l.a && f !== l.a + l.len)) return null;
        const camera = eyeAt(f)?.camera;
        if (!camera) return null;
        const at = [0, 1, 2].map((c) => l.tr!.at[4 * (f - l.a) + c]);
        const q = camera(at[0], at[1], at[2]);
        const k = hits.get(f)!;
        return Math.hypot(q.x - k.x, q.y - k.y) < NEAR_HIT * scale && at[2] > LOWEST && at[2] < HIGHEST ? at : null;
      };
      const meet = legs.map((l, j): Hint | null => {
        const p = passes(legs[j - 1], l.a);
        const q = passes(l, l.a);
        if (!p || !q) return null;
        // the picture hardly tells how far away it is: the one closer to the hitter counts more
        const trust = (o: number[]) => 1 / (0.1 + (l.from.pos ? (o[0] - l.from.pos.x) ** 2 + (o[1] - l.from.pos.y) ** 2 : 0));
        const w = trust(p) / (trust(p) + trust(q));
        const [x, y, z] = p.map((v, c) => w * v + (1 - w) * q[c]);
        return { pos: { x, y }, off: 0.25, z, offZ: 0.25 };
      });
      legs.forEach((l, j) => {
        const end = l.a + l.len === l.b && l.toHit;
        if (!l.tr || (!meet[j] && !(end && meet[j + 1]))) return;
        const tr = solve(j, l.len, meet[j] ?? hint(l.from), end ? (meet[j + 1] ?? hint(l.to)) : null, l.tr);
        if (tr && fine(tr) && tr.fits >= l.tr.fits - 0.1) l.tr = tr;
      });
    }

    for (const l of legs) {
      if (!l.tr) continue;
      const { at } = l.tr;
      for (let f = 0; f <= l.len; f++) {
        ground[2 * (l.a + f)] = at[4 * f];
        ground[2 * (l.a + f) + 1] = at[4 * f + 1];
        speed[l.a + f] = at[4 * f + 3] * 3.6;
      }
    }
  }

  /** where the shuttle was at frame j, as the camera of frame f would have seen it */
  function seenFrom(j: number, f: number): Pt {
    const p = { x: img[2 * j], y: img[2 * j + 1] };
    return court.at(j) === court.at(f) ? p : court.fromBase(f, court.toBase(j, p));
  }

  function flight(a: number, b: number, from: Pt | null, to: Pt | null) {
    const A = from ?? to ?? { x: COURT_W / 2, y: NET_Y };
    const B = to ?? A;
    const D = Math.hypot(B.x - A.x, B.y - A.y);
    const T = (b - a) / fps;
    // horizontal motion with quadratic drag: x(t) = L ln(1 + v0 t / L)
    const v0 = (DRAG_L * (Math.exp(D / DRAG_L) - 1)) / T;
    const raw = new Float32Array(b - a + 1);
    for (let f = a; f <= b; f++) {
      const t = (f - a) / fps;
      const s = D > 0.01 ? (DRAG_L * Math.log(1 + (v0 * t) / DRAG_L)) / D : 0;
      const g = { x: A.x + (B.x - A.x) * s, y: A.y + (B.y - A.y) * s };
      ground[2 * f] = g.x;
      ground[2 * f + 1] = g.y;

      // across the picture: measured, using the image scale at the shuttle's depth
      const calib = court.at(f);
      const p = Math.max(a, f - 1);
      const q = Math.min(b, f + 1);
      const before = seenFrom(p, f);
      const after = seenFrom(q, f);
      const scale = calib ? pxPerMeter(calib, g) : NaN;
      const across = (Math.hypot(after.x - before.x, after.y - before.y) / scale / (q - p)) * fps;

      // towards/away from the camera: the share of the modelled ground speed that the picture can't show
      let depth = 0;
      if (calib && D > 0.01) {
        const e = 0.25 / D;
        const i0 = toImg(calib, { x: g.x - (B.x - A.x) * e, y: g.y - (B.y - A.y) * e });
        const i1 = toImg(calib, { x: g.x + (B.x - A.x) * e, y: g.y + (B.y - A.y) * e });
        const sin = Math.min(1, Math.abs(i1.x - i0.x) / 0.5 / scale);
        depth = (v0 / (1 + (v0 * t) / DRAG_L)) * Math.sqrt(1 - sin * sin);
      }
      const v = Math.hypot(across, depth);
      raw[f - a] = Number.isFinite(v) ? Math.min(MAX_MS, v) * 3.6 : NaN;
    }
    // smooth within the flight only, so the jump at each hit stays sharp
    speed.set(smooth1(raw, 2), a);
  }
}
