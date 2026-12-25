import type { Key, LostPoint, Project } from '../types';
import { isVisible, toCourt } from '../calibration/calib';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import type { Court } from '../calibration/moves';

/** seconds a lost point takes to drain from the bar */
const DRAIN_S = 0.6;
/** a path that resumes sooner than this was only hidden for a moment, the rally went on */
const RALLY_BREAK_S = 1.5;
/** metres outside the lines that still count as a landing (calibration is never perfect) */
const LANDING_MARGIN = 2;

/** a recognised end this close to one of the user's own is the same end */
const SAME_END_S = 1.5;

export interface RallyEnd extends LostPoint {
  /** 'auto' from the landing spot, 'found' recognised in the path, 'manual' set by the user */
  source: 'auto' | 'found' | 'manual';
}

type Tracks = { court: Float32Array }[];

/** Side of the net of a player at frame f (last known one if not tracked right then), 0 = unknown. */
function sideAt(track: Tracks[number], f: number): number {
  for (let i = Math.min(f, track.court.length / 2 - 1); i >= 0; i--) {
    const y = track.court[2 * i + 1];
    if (!Number.isNaN(y)) return y < NET_Y ? -1 : 1;
  }
  return 0;
}

/** Player indexes on either side of the net at frame f. */
export function teamsAt(players: Tracks, f: number): [number[], number[]] {
  const sides = players.map((t) => sideAt(t, f));
  const a = sides.flatMap((s, i) => (s < 0 ? [i] : []));
  const b = sides.flatMap((s, i) => (s > 0 ? [i] : []));
  if (a.length && b.length) return [a, b];
  const half = players.length / 2;
  const all = players.map((_, i) => i);
  return [all.slice(0, half), all.slice(half)];
}

/**
 * Rallies end where the user ended the shuttle path with X; the side it landed on loses the point.
 * Automatic finding only loses sight of the shuttle, that alone never costs a point.
 */
function detectRallyEnds(keys: Key[], players: Tracks, court: Court, fps: number): RallyEnd[] {
  const out: RallyEnd[] = [];
  keys.forEach((k, i) => {
    const last = keys[i - 1];
    if (!k.hidden || k.auto || !last || last.hidden) return;
    const next = keys.slice(i + 1).find((o) => !o.hidden);
    if (next && next.f - last.f < RALLY_BREAK_S * fps) return;
    const calib = court.at(last.f);
    const p = calib ? toCourt(calib, last) : null;
    const m = LANDING_MARGIN;
    const onFloor = p && calib && isVisible(calib, p) && p.x > -m && p.x < COURT_W + m && p.y > -m && p.y < COURT_L + m;
    out.push({ f: last.f, losers: onFloor ? teamsAt(players, last.f)[p.y < NET_Y ? 0 : 1] : [], source: 'auto' });
  });
  return out;
}

/** All rally ends: the user's own ones (X, choices), and recognised ones where the user has none. */
export function rallyEnds(p: Project, keys: Key[], players: Tracks, court: Court): RallyEnd[] {
  const byFrame = new Map(detectRallyEnds(keys, players, court, p.fps).map((e) => [e.f, e]));
  for (const pt of p.points) if (!pt.auto) byFrame.set(pt.f, { ...pt, source: 'manual' });
  const own = [...byFrame.values()];
  for (const pt of p.points) {
    if (!pt.auto) continue;
    const same = own.filter((e) => Math.abs(e.f - pt.f) < SAME_END_S * p.fps);
    if (!same.length) byFrame.set(pt.f, { ...pt, source: 'found' });
    // after X the shuttle may have rolled under the net already: the recognised landing knows better
    else if (pt.losers.length) for (const e of same) if (e.source === 'auto') e.losers = pt.losers;
  }
  return [...byFrame.values()].sort((a, b) => a.f - b.f);
}

/** HP of one player per frame: running drains it slowly, every lost point takes a chunk. */
export function hpSeries(p: Project, player: number, dist: Float32Array, ends: RallyEnd[]): Float32Array {
  const hp = new Float32Array(dist.length).fill(p.players[player].health);
  if (!p.hp.auto) return hp;
  const lost = ends.filter((e) => e.losers.includes(player));
  for (let f = 0; f < hp.length; f++) {
    hp[f] -= dist[f] * p.hp.perMeter;
    for (const e of lost) if (f > e.f) hp[f] -= p.hp.perPoint * Math.min(1, (f - e.f) / (DRAIN_S * p.fps));
    hp[f] = Math.max(0, hp[f]);
  }
  return hp;
}
