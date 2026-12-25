import type { Project } from '../types';
import { pxPerMeter, toCourt, type Calib } from '../calibration/calib';
import type { Court } from '../calibration/moves';
import { inFrames, keysInBase, playerSeries, shuttleSeries, smooth1, smoothXY } from './interp';
import { shuttleFlight, type Shot } from './flight';
import { hpSeries, rallyEnds, type RallyEnd } from './hp';

export interface PlayerSeries {
  /** smoothed feet position in px of each frame's own picture, interleaved, NaN = not present */
  img: Float32Array;
  /** on-screen body height px */
  h: Float32Array;
  /** court metres, interleaved */
  court: Float32Array;
  /** cumulative distance covered in metres */
  dist: Float32Array;
  /** 1 where the position is estimated because the detector lost the player */
  predicted: Uint8Array;
}

export interface ShuttleSeries {
  img: Float32Array;
  /** estimated position below the shuttle, court metres */
  court: Float32Array;
  /** km/h estimate, see flight.ts */
  speed: Float32Array;
  peak: Float32Array;
  /** cumulative shot count */
  shots: Int32Array;
  shotFrames: number[];
  /** the marked shots in order: who, what kind, how fast (needs the court calibration) */
  shotList: Shot[];
  /** 1 where the position is predicted across an unseen gap */
  predicted: Uint8Array;
  /** 1 where the shuttle is predicted or outside the video frame */
  unseen: Uint8Array;
}

export interface Derived {
  n: number;
  players: PlayerSeries[];
  /** HP per player and frame */
  hp: Float32Array[];
  rallyEnds: RallyEnd[];
  shuttle: ShuttleSeries;
}

const COURT_BOUNDS = { x0: -4, x1: 10.1, y0: -5, y1: 18.4 };
const inBounds = (x: number, y: number) =>
  x >= COURT_BOUNDS.x0 && x <= COURT_BOUNDS.x1 && y >= COURT_BOUNDS.y0 && y <= COURT_BOUNDS.y1;

/** Map an xy series in the base picture to court metres (NaN where outside sensible bounds). */
function toCourtSeries(img: Float32Array, calib: Calib | null): Float32Array {
  const out = new Float32Array(img.length).fill(NaN);
  if (!calib) return out;
  for (let i = 0; i < img.length; i += 2) {
    if (Number.isNaN(img[i])) continue;
    const c = toCourt(calib, { x: img[i], y: img[i + 1] });
    if (Number.isFinite(c.x) && inBounds(c.x, c.y)) {
      out[i] = c.x;
      out[i + 1] = c.y;
    }
  }
  return out;
}

const DEFAULT_BODY_PX = 160;
const BODY_M = 1.75;
/** a player cannot move more than this per frame; bigger jumps are ID switches / glitches */
const MAX_STEP_M = 0.6;

function derivePlayer(keys: Project['players'][number]['keys'], n: number, smooth: number, view: Court): PlayerSeries {
  const raw = playerSeries(keysInBase(keys, view), n);
  const path = smoothXY(raw.xy, smooth);
  const img = inFrames(path, view);
  const h = smooth1(raw.h, smooth);
  const court = toCourtSeries(path, view.base);
  const dist = new Float32Array(n);
  let acc = 0;
  for (let f = 0; f < n; f++) {
    if (f > 0 && !Number.isNaN(court[2 * f]) && !Number.isNaN(court[2 * f - 2])) {
      const d = Math.hypot(court[2 * f] - court[2 * f - 2], court[2 * f + 1] - court[2 * f - 1]);
      if (d < MAX_STEP_M) acc += d;
    }
    dist[f] = acc;
    if (Number.isNaN(img[2 * f])) continue;
    if (Number.isNaN(h[f])) {
      let est = DEFAULT_BODY_PX;
      const calib = view.at(f);
      if (calib && !Number.isNaN(court[2 * f])) {
        const s = pxPerMeter(calib, { x: court[2 * f], y: court[2 * f + 1] });
        if (Number.isFinite(s)) est = s * BODY_M;
      }
      h[f] = est;
    }
  }
  return { img, h, court, dist, predicted: raw.predicted };
}

/** Count direction reversals of a 1-D signal with hysteresis; returns frames of each shot. */
function detectShots(v: Float32Array, thr: number, gapReset: number, keepAlive: Uint8Array): number[] {
  const shots: number[] = [];
  let dir = 0;
  let start = 0;
  let startF = 0;
  let ext = 0;
  let extF = 0;
  let lastValid = -Infinity;
  let wasUnseen = false;
  let resumed = false;
  for (let i = 0; i < v.length; i++) {
    const val = v[i];
    if (keepAlive[i] && Number.isFinite(lastValid)) {
      // shuttle is in the air but unseen: the rally continues, don't reset
      lastValid = i;
      wasUnseen = true;
      continue;
    }
    if (Number.isNaN(val)) continue;
    if (wasUnseen) {
      // back in view after an unseen stretch: it is the same flight coming down.
      // The floor projection of a rising/falling shuttle swings back and forth, so restart
      // direction tracking without counting a new shot.
      wasUnseen = false;
      resumed = true;
      dir = 0;
      start = ext = val;
      startF = extF = i;
    } else if (i - lastValid > gapReset) {
      resumed = false;
      dir = 0;
      start = ext = val;
      startF = extF = i;
    }
    lastValid = i;
    if (dir === 0) {
      if (Math.abs(val - start) > thr) {
        if (!resumed) shots.push(startF);
        resumed = false;
        dir = Math.sign(val - start);
        ext = val;
        extF = i;
      }
    } else if (dir > 0) {
      if (val >= ext) {
        ext = val;
        extF = i;
      } else if (ext - val > thr) {
        shots.push(extF);
        dir = -1;
        ext = val;
        extF = i;
      }
    } else {
      if (val <= ext) {
        ext = val;
        extF = i;
      } else if (val - ext > thr) {
        shots.push(extF);
        dir = 1;
        ext = val;
        extF = i;
      }
    }
  }
  return shots;
}

export interface FrameSize {
  w: number;
  h: number;
}

function deriveShuttle(p: Project, n: number, view: Court, size: FrameSize, players: PlayerSeries[], ends: RallyEnd[], quick: boolean): ShuttleSeries {
  const keys = [...p.shuttle].sort((a, b) => a.f - b.f);
  const maxGap = Math.max(Math.round(p.fps * (p.shuttlePredict ? 4.5 : 3)), p.shuttleStep * 4);
  const predictGap = Math.max(2 * p.shuttleStep + 1, 8);
  const interp = shuttleSeries(keysInBase(keys, view), n, { maxGap, predictGap, predict: p.shuttlePredict });
  const path = smoothXY(interp.xy, p.shuttleSmooth);
  const img = inFrames(path, view);
  const predicted = interp.predicted;
  const unseen = new Uint8Array(n);
  for (let f = 0; f < n; f++) {
    const x = img[2 * f];
    const y = img[2 * f + 1];
    if (predicted[f] || (!Number.isNaN(x) && (x < 0 || y < 0 || x > size.w || y > size.h))) unseen[f] = 1;
  }
  // plain floor projection, only used to count direction changes;
  // a shuttle above the frame is high in the air, where it is meaningless
  const court = toCourtSeries(path, view.base);
  for (let f = 0; f < n; f++) if (unseen[f]) court[2 * f] = court[2 * f + 1] = NaN;

  const { speed, ground, shots: shotList } = shuttleFlight(img, keys, players, view, p.fps, ends.map((e) => e.f), size, quick);
  const peak = new Float32Array(n);
  let pk = 0;
  for (let f = 0; f < n; f++) {
    if (!Number.isNaN(speed[f])) pk = Math.max(pk, speed[f]);
    peak[f] = pk;
  }

  let shotFrames: number[];
  const marked = keys.filter((k) => k.hit && !k.hidden).map((k) => k.f);
  if (p.shotMode === 'manual' || marked.length) {
    shotFrames = marked;
  } else {
    const useCourt = !!view.base;
    const series = new Float32Array(n).fill(NaN);
    for (let f = 0; f < n; f++) series[f] = useCourt ? court[2 * f + 1] : path[2 * f];
    shotFrames = detectShots(series, useCourt ? 1.5 : 80, p.fps, unseen);
  }
  const shots = new Int32Array(n);
  for (const f of shotFrames) if (f >= 0 && f < n) shots[f]++;
  for (let f = 1; f < n; f++) shots[f] += shots[f - 1];
  return { img, court: ground, speed, peak, shots, shotFrames, shotList, predicted, unseen };
}

/** quick = leave out the slow part (flights in space), for while something is being dragged */
export function derive(p: Project, n: number, court: Court, size: FrameSize, quick = false): Derived {
  const players = p.players.map((pl) => derivePlayer(pl.keys, n, p.playerSmooth, court));
  const active = players.slice(0, p.numPlayers);
  const ends = rallyEnds(p, [...p.shuttle].sort((a, b) => a.f - b.f), active, court);
  return {
    n,
    players,
    hp: players.map((pl, i) => hpSeries(p, i, pl.dist, ends)),
    rallyEnds: ends,
    shuttle: deriveShuttle(p, n, court, size, active, ends, quick),
  };
}

export const at = (s: Float32Array, f: number) => ({ x: s[2 * f], y: s[2 * f + 1] });
