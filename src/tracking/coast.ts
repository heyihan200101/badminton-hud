import type { Key, Pt } from '../types';
import { toImg } from '../calibration/calib';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import type { Court } from '../calibration/moves';

/** how long a lost player keeps gliding on momentum */
export const COAST_S = 0.5;
/** a player found again within this time gets the gap filled with a smooth curve */
export const BRIDGE_S = 2;
/** dropouts up to this long are just interpolated, without being shown as predicted */
const IGNORE_S = 0.2;
/** time constant with which the glide slows down */
const DAMP_S = 0.3;
const MAX_SPEED = 6; // m/s
/** window used to measure the speed on either side of a gap */
const VEL_WINDOW_S = 0.3;

/** One real detection of a player; feet and h are px in the picture of frame f. */
export interface Observation {
  f: number;
  court: Pt;
  feet: Pt;
  h?: number;
}

/**
 * The camera may have been moved between two frames: where feet at p in the picture of frame `from` are in that of
 * frame `to`, and how many times bigger the person looks there.
 */
export function carry(court: Court, from: number, to: number, p: Pt): { feet: Pt; k: number } {
  const calib = court.at(from);
  if (!court.moved || (calib && calib === court.at(to))) return { feet: p, k: 1 };
  const at = (dx: number) => court.fromBase(to, court.toBase(from, { x: p.x + dx, y: p.y }));
  const l = at(-50);
  const r = at(50);
  return { feet: at(0), k: Math.hypot(r.x - l.x, r.y - l.y) / 100 };
}

export function clampSpeed(v: Pt): Pt {
  const s = Math.hypot(v.x, v.y);
  return s > MAX_SPEED ? { x: (v.x * MAX_SPEED) / s, y: (v.y * MAX_SPEED) / s } : v;
}

/** Inertial position dt seconds after the last sighting; the speed decays exponentially. */
export function coast(pos: Pt, vel: Pt, dt: number): Pt {
  const k = DAMP_S * (1 - Math.exp(-dt / DAMP_S));
  return { x: pos.x + vel.x * k, y: pos.y + vel.y * k };
}

/** Velocity (m/s) as the least-squares slope of a few observations. */
function fitVelocity(obs: Observation[], fps: number): Pt {
  if (obs.length < 3) return { x: 0, y: 0 };
  const mean = (g: (o: Observation) => number) => obs.reduce((a, o) => a + g(o), 0) / obs.length;
  const mf = mean((o) => o.f);
  const mx = mean((o) => o.court.x);
  const my = mean((o) => o.court.y);
  let den = 0;
  let nx = 0;
  let ny = 0;
  for (const o of obs) {
    const t = (o.f - mf) / fps;
    den += t * t;
    nx += t * (o.court.x - mx);
    ny += t * (o.court.y - my);
  }
  return clampSpeed({ x: nx / den, y: ny / den });
}

/** Keep a predicted point near the court and on the same side of the net as `ref`. */
function keepOnSide(p: Pt, ref: Pt, margin: number): Pt {
  const near = ref.y < NET_Y;
  const lo = Math.min(ref.y, near ? -margin : NET_Y);
  const hi = Math.max(ref.y, near ? NET_Y : COURT_L + margin);
  return {
    x: Math.max(Math.min(ref.x, -margin), Math.min(Math.max(ref.x, COURT_W + margin), p.x)),
    y: Math.max(lo, Math.min(hi, p.y)),
  };
}

export interface BridgeOptions {
  fps: number;
  stride: number;
  /** last frame that was analysed */
  lastF: number;
  /** metres around the court in which players are tracked */
  margin: number;
}

/**
 * Turn one player's detections into keyframes and deal with the dropouts:
 * - found again within BRIDGE_S: smooth curve matching position and speed on both sides
 * - otherwise: glide on momentum for COAST_S, then hide until the next detection
 * Estimated keys carry `pred`.
 */
export function bridgeTrack(obs: Observation[], court: Court, o: BridgeOptions): Key[] {
  const { fps, stride, lastF, margin } = o;
  const out: Key[] = [];
  const pushPred = (f: number, pos: Pt, h: number | undefined) => {
    const calib = court.at(f);
    const p = calib && toImg(calib, pos);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) out.push({ f, x: p.x, y: p.y, h, pred: true });
  };
  /** body height of a sighting, as big as it would look in the picture of frame f */
  const heightAt = (s: Observation, f: number) => s.h && s.h * carry(court, s.f, f, s.feet).k;
  const win = VEL_WINDOW_S * fps;

  obs.forEach((a, i) => {
    out.push({ f: a.f, x: a.feet.x, y: a.feet.y, h: a.h });
    const b = obs[i + 1];
    const gap = (b ? b.f : lastF) - a.f;
    if (gap <= Math.max(stride, IGNORE_S * fps)) return;

    // speed from the sightings just before (and below: just after) the gap
    const before = [a];
    for (let j = i - 1; j >= 0 && a.f - obs[j].f <= win; j--) before.unshift(obs[j]);
    const va = fitVelocity(before, fps);

    if (b && gap <= BRIDGE_S * fps) {
      const after = [b];
      for (let j = i + 2; j < obs.length && obs[j].f - b.f <= win; j++) after.push(obs[j]);
      const vb = fitVelocity(after, fps);
      // cubic Hermite; momentum only matters for a short time, so long gaps don't overshoot
      const T = Math.min(gap / fps, 2 * DAMP_S);
      const sameSide = a.court.y < NET_Y === b.court.y < NET_Y;
      for (let f = a.f + stride; f < b.f; f += stride) {
        const t = (f - a.f) / gap;
        const h00 = (1 + 2 * t) * (1 - t) ** 2;
        const h10 = t * (1 - t) ** 2;
        const h01 = t * t * (3 - 2 * t);
        const h11 = t * t * (t - 1);
        const p = {
          x: h00 * a.court.x + h10 * T * va.x + h01 * b.court.x + h11 * T * vb.x,
          y: h00 * a.court.y + h10 * T * va.y + h01 * b.court.y + h11 * T * vb.y,
        };
        const ha = heightAt(a, f);
        const hb = heightAt(b, f);
        const h = ha !== undefined && hb !== undefined ? ha + (hb - ha) * t : (ha ?? hb);
        pushPred(f, sameSide ? keepOnSide(p, t < 0.5 ? a.court : b.court, margin) : p, h);
      }
      return;
    }

    const limit = a.f + COAST_S * fps;
    let f = a.f + stride;
    for (; f <= limit && f <= lastF; f += stride) pushPred(f, keepOnSide(coast(a.court, va, (f - a.f) / fps), a.court, margin), heightAt(a, f));
    if (f <= lastF && (!b || f < b.f)) out.push({ f, x: 0, y: 0, hidden: true });
  });
  return out;
}
