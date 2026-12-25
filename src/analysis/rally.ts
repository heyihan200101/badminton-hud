import type { Key, LostPoint, Project, Pt } from '../types';
import { toCourt } from '../calibration/calib';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import type { Court } from '../calibration/moves';
import { sortKeys } from '../data/project';
import type { Derived } from './derive';
import { bodySize, chooseHits, findJoints, LONGEST, type Hit, type Joint, type PathPoint, type Scene } from './hits';
import { jolted, zoomAt } from './interp';

/**
 * Shots and rally ends from the shuttle path (times in 1/30 s, positions in px of a picture 1920 wide). When the camera
 * was knocked, all of it is seen in the picture that the court points were set in: a knock must not look like a shot.
 *
 * A rally ends where the shuttle bounces off the floor, or where it was last seen. Who loses the point is only
 * filled in when it is clear: the place on the floor and the last hitter must tell the same story. Everything else
 * (hidden landing, close to the net, outside the lines) is left for the user to choose, because a wrong point costs HP.
 */

/** fewer shots than this: most likely the shuttle being passed back between two rallies */
const RALLY_HITS = 3;
/** closer to the net than this (m) the place on the floor does not tell the side */
const NET_M = 0.8;
/** a shuttle that comes down on the hitter's own side lands within this distance (m) of the net */
const SHORT_M = 3;
/** further outside the lines than this (m): could be out */
const OUT_M = 0.4;
/** nothing further outside the lines than this (m) counts as a landing */
const AROUND_M = 2.5;
/** a bounce keeps less than this share of the falling speed */
const BOUNCE = 0.5;
const WEAK = 0.6;
/** unseen for longer than this ends the rally */
const LOST = LONGEST / 2;
/** seconds around a moment in which a player's side of the net is judged */
const SIDE_S = 10;
/** before a serve everybody stands still: at least half of the players walk slower than this (m/s) in the second before */
const STILL = 0.5;
/** a shot faster than this (km/h) is not a pass; one alone can be a shuttle that was mixed up */
const QUICK_KMH = 55;
/** a shot this close (s) to one the user decided on is the same one */
const SAME_HIT_S = 0.27;

export interface FoundRally {
  hits: Hit[];
  end: number;
  /** side of the net that loses (0 / 1), null = the user has to choose */
  loser: number | null;
}

/**
 * Splits the shots into rallies and finds the end of each. `floor` = place on the court (m) of a point on the floor,
 * null without calibration; farY = picture height of the far end of the court.
 */
export function splitRallies(path: PathPoint[], joints: Joint[], hits: Hit[], scene: Scene, floor: ((p: Pt) => Pt) | null, farY: number): FoundRally[] {
  const size = (y: number) => Math.max(40, scene.body(Math.max(y, farY)));
  // nothing that lies on the court floor is higher in the picture than the far line
  const low = (y: number) => y > farY - 0.15 * size(y);
  const sideOf = (p: Pt) => (p.y < NET_Y ? 0 : 1);
  const landings: { t: number; p: Pt }[] = [];
  for (const j of floor ? joints : []) {
    const h = size(j.y);
    const falls = j.before.y > 0.03 * h && j.after.y < BOUNCE * j.before.y && j.weak > WEAK && j.gap < 0.3 * h;
    if (!falls || !low(j.y) || Math.max(...j.scores) >= 0.5 || hits.some((x) => Math.abs(x.t - j.t) < 0.5)) continue;
    const p = floor!(j);
    if (p.x > -AROUND_M && p.x < COURT_W + AROUND_M && p.y > -AROUND_M && p.y < COURT_L + AROUND_M) landings.push({ t: j.t, p });
  }

  const finish = (list: Hit[], next: number): FoundRally => {
    const last = list[list.length - 1];
    const land = landings.find((l) => l.t > last.t + 3 && l.t < Math.min(next, last.t + LONGEST));
    if (land) {
      const outside = Math.max(-land.p.x, land.p.x - COURT_W, -land.p.y, land.p.y - COURT_L);
      const net = Math.abs(land.p.y - NET_Y);
      const side = sideOf(land.p);
      const clear = outside <= OUT_M && net >= NET_M && last.side >= 0 && (side !== last.side || net < SHORT_M);
      return { hits: list, end: land.t, loser: clear ? side : null };
    }
    // no landing seen: the last sight before a long gap
    let end = last.t;
    for (const p of path) {
      if (p.t <= last.t) continue;
      if (p.t - end > LOST || p.t >= next - 1 || p.t - last.t > LONGEST) break;
      end = p.t;
    }
    const tail = path.filter((p) => p.t >= end - 6 && p.t <= end);
    let loser: number | null = null;
    if (floor && last.side >= 0 && tail.length >= 3 && end - last.t < LONGEST - 5) {
      const b = tail[tail.length - 1];
      const falling = (b.y - tail[0].y) / (b.t - tail[0].t) > 0.05 * size(b.y);
      const p = floor(b);
      if (falling && low(b.y) && Math.abs(p.y - NET_Y) > NET_M && sideOf(p) !== last.side) loser = 1 - last.side;
    }
    return { hits: list, end, loser };
  };

  const out: FoundRally[] = [];
  let cur: Hit[] = [];
  for (const h of hits) {
    const prev = cur[cur.length - 1];
    // what follows a landing is somebody picking the shuttle up
    if (prev && (h.t - prev.t > LONGEST || landings.some((l) => l.t > prev.t + 3 && l.t < h.t - 2))) {
      out.push(finish(cur, h.t));
      cur = [];
    }
    cur.push(h);
  }
  if (cur.length) out.push(finish(cur, Infinity));
  return out;
}

/** What was recognised, in frames and video px. */
export interface RallyMarks {
  hits: { f: number; x: number; y: number }[];
  ends: LostPoint[];
}

/** Looks for shots and rally ends in the whole shuttle path. */
export async function findRallyMarks(
  keys: Key[],
  p: Project,
  derived: Derived,
  court: Court,
  width: number,
  pause?: (done: number) => Promise<void> | void,
): Promise<RallyMarks> {
  const unit = 30 / p.fps;
  const scale = 1920 / width;
  const path: PathPoint[] = [];
  for (const k of sortKeys(keys)) {
    const t = k.f * unit;
    if (k.hidden || (path.length && t < path[path.length - 1].t + 0.9) || jolted(court, k, width)) continue;
    const q = court.toBase(k.f, k);
    path.push({ t, x: q.x * scale, y: q.y * scale });
  }

  const active = derived.players.slice(0, p.numPlayers);
  const feet = (i: number, f: number) => court.toBase(f, { x: active[i].img[2 * f], y: active[i].img[2 * f + 1] });
  const seen: [number, number][] = [];
  active.forEach((pl, i) => {
    for (let f = 0; f < derived.n; f += 10) {
      const q = feet(i, f);
      if (!Number.isNaN(q.y)) seen.push([q.y * scale, (pl.h[f] / zoomAt(court, f, q)) * scale]);
    }
  });
  const scene: Scene = {
    players: active.length,
    feet: (i, t) => {
      const q = feet(i, Math.min(derived.n - 1, Math.max(0, Math.round(t / unit))));
      return Number.isNaN(q.x) ? null : { x: q.x * scale, y: q.y * scale };
    },
    side: (i, t) => {
      const f = Math.round(t / unit);
      let far = 0;
      for (let k = -SIDE_S; k <= SIDE_S; k += 0.5) far += Math.sign(active[i].court[2 * (f + Math.round(k * p.fps)) + 1] - NET_Y) || 0;
      return far > 0 ? 1 : far < 0 ? 0 : -1;
    },
    body: bodySize(seen),
  };
  const joints = await findJoints(path, scene, pause);
  const hits = chooseHits(joints, scene);
  const { base } = court;
  const floor = base ? (q: Pt) => toCourt(base, { x: q.x / scale, y: q.y / scale }) : null;
  const farY = base ? Math.min(...p.calibPts.map((q) => q.y)) * scale : 0;

  const marks: RallyMarks = { hits: [], ends: [] };
  const r1 = (v: number) => Math.round(v * 10) / 10;
  for (const r of splitRallies(path, joints, hits, scene, floor, farY)) {
    if (r.hits.length < RALLY_HITS) continue;
    for (const h of r.hits) {
      const f = Math.round(h.t / unit);
      const q = court.fromBase(f, { x: h.x / scale, y: h.y / scale });
      marks.hits.push({ f, x: r1(q.x), y: r1(q.y) });
    }
    const losers = r.loser === null ? [] : active.flatMap((_, i) => (scene.side(i, r.end) === r.loser ? [i] : []));
    marks.ends.push({ f: Math.round(r.end / unit), losers, auto: true });
  }
  return marks;
}

/**
 * Between two rallies the shuttle is passed around while people walk back to their places. Takes away "rallies" that
 * nobody stood still for and that hold no more than one quick shot, and a pass that was taken for the shot before the
 * serve. `d` = what follows from the project with these marks in it. Without tracked players everything stays.
 */
export function dropPasses(marks: RallyMarks, p: Project, d: Derived): RallyMarks {
  const step = Math.max(1, Math.round(p.fps / 6));
  const walks = (f: number) => {
    const speeds: number[] = [];
    for (const { court } of d.players.slice(0, p.numPlayers)) {
      let way = 0;
      let n = 0;
      for (let k = 1; k <= 6; k++) {
        const a = Math.max(0, f - k * step);
        const m = Math.hypot(court[2 * (a + step)] - court[2 * a], court[2 * (a + step) + 1] - court[2 * a + 1]);
        if (Number.isNaN(m)) continue;
        way += m;
        n++;
      }
      if (n >= 3) speeds.push((way / n) * (p.fps / step));
    }
    if (speeds.length < 2) return false;
    speeds.sort((a, b) => a - b);
    const mid = speeds.length / 2;
    return (speeds[Math.ceil(mid) - 1] + speeds[Math.floor(mid)]) / 2 >= STILL;
  };
  const out: RallyMarks = { hits: [], ends: [] };
  let from = -1;
  for (const end of [...marks.ends].sort((a, b) => a.f - b.f)) {
    let hits = marks.hits.filter((h) => h.f > from && h.f <= end.f);
    from = end.f;
    if (hits.length > 1 && walks(hits[0].f)) {
      const quick = d.shuttle.shotList.filter((s) => s.f >= hits[0].f - 1 && s.f <= end.f && s.speed >= QUICK_KMH).length;
      // the last shot does not count: nothing was played after it
      if (quick < 2 && hits.slice(0, -1).every((h) => walks(h.f))) continue;
      if (!walks(hits[1].f)) hits = hits.slice(1);
    }
    out.hits.push(...hits);
    out.ends.push(end);
  }
  return out;
}

/** Takes the recognised shots and rally ends away again; everything the user marked stays. */
export function clearRallyMarks(p: Project): Project {
  return {
    ...p,
    shuttle: p.shuttle.map((k) => (k.found ? { ...k, hit: undefined, found: undefined } : k)),
    points: p.points.filter((o) => !o.auto),
  };
}

/** Puts recognised shots and rally ends into the project, in place of earlier ones. What the user marked wins. */
export function applyRallyMarks(p: Project, marks: RallyMarks): Project {
  const clean = clearRallyMarks(p);
  const decided = clean.shuttle.filter((k) => k.hit !== undefined).map((k) => k.f);
  const byFrame = new Map(clean.shuttle.map((k) => [k.f, k]));
  for (const h of marks.hits) {
    if (decided.some((f) => Math.abs(f - h.f) <= SAME_HIT_S * p.fps)) continue;
    const near = [h.f, h.f - 1, h.f + 1].map((f) => byFrame.get(f)).find((k) => k && !k.hidden);
    // the shuttle is often blurred right at the racket: then the shot goes where the two flights meet
    const key: Key = near ?? { ...h, auto: true };
    if (near || !byFrame.has(h.f)) byFrame.set(key.f, { ...key, hit: true, found: true });
  }
  return { ...clean, shuttle: sortKeys([...byFrame.values()]), points: [...clean.points, ...marks.ends] };
}
