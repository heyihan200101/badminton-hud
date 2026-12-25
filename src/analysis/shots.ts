import type { ShotType } from '../types';
import { NET_Y } from '../calibration/court';
import { landing, type Trajectory } from './trajectory';

/**
 * Names a shot by its flight. The usual definitions, in numbers:
 *
 * - smash: hit above the head, hard, downwards
 * - drop: from the middle or the back of the court, falls down close behind the net
 * - clear: hit above the head, high to the back of the court
 * - net: from close to the net to close behind it (hairpin)
 * - lift: hit below the net, high to the back
 * - drive: fast and flat over the net
 * - serve: the first shot of a rally, hit below the net
 */

/** everything a shot is judged by (metres, m/s, degrees) */
export interface ShotLook {
  /** speed right after the hit */
  v: number;
  /** direction right after the hit: 90 = straight up */
  rise: number;
  /** height of the hit */
  z: number;
  /** hitter's distance to the net */
  back: number;
  /** how far behind the net it would land */
  deep: number;
  /** highest point above the hit */
  climb: number;
}

export function look(tr: Trajectory, side: number): ShotLook {
  const [vx, vy, vz] = tr.v;
  const away = side < 0 ? 1 : -1;
  let top = tr.start[2];
  for (let i = 2; i < tr.at.length; i += 4) top = Math.max(top, tr.at[i]);
  return {
    v: Math.hypot(vx, vy, vz),
    rise: (Math.atan2(vz, Math.hypot(vx, vy)) * 180) / Math.PI,
    z: tr.start[2],
    back: away * (NET_Y - tr.start[1]),
    deep: away * (landing(tr, NET_Y).y - NET_Y),
    climb: top - tr.start[2],
  };
}

/** m; above it a shot is hit over the head (the net is 1.55 m high) */
const HIGH = 1.5;
/** m from the net: the back of the court begins */
const BACK = 4;

export function nameShot(l: ShotLook, first: boolean): ShotType {
  if (first && l.z < 1.6) return 'serve';
  if (l.z > HIGH || (l.back > BACK && l.z > HIGH - 0.2)) {
    // from the back of the court even a hard smash starts almost flat
    if ((l.climb < 0.5 && l.v > 40 && l.deep < 5.5) || (l.rise < 2 && l.v > 30) || (l.rise < -10 && l.v > 20)) return 'smash';
    if (l.deep < 4.2 && l.climb < 1) return l.back < 2.5 ? 'net' : 'drop';
    return l.climb > 0.8 || (l.back > BACK && l.deep > 5) ? 'clear' : 'drive';
  }
  if (l.climb > 2 || (l.climb > 1.2 && l.deep > 2.8)) return 'lift';
  if (l.deep < 3.6) return l.back < BACK ? 'net' : 'drop';
  return 'drive';
}
