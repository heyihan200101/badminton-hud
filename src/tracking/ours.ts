import type { Pt } from '../types';
import { split, type Flight, type PathPoint } from '../analysis/hits';
import { fitTrajectory, type Hint, type Seen, type Trajectory } from '../analysis/trajectory';
import type { Calib } from '../calibration/calib';
import { cameraOf, type Camera } from '../calibration/camera';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import type { Court } from '../calibration/moves';
import { bestPath, type Spot } from './shuttlePath';

/**
 * Several courts in one picture: which shuttle is ours?
 *
 * In the picture a shuttle of the court behind can be right above our own. But everything falls equally fast, so what is
 * further away falls more slowly in the picture. That places every flight in the hall (see trajectory.ts), and a flight
 * that can't have been played on our court is taken away. The path is then chosen again from what is left, until
 * nothing foreign is in it any more. One flight alone can't always tell, least of all close to a border that two courts
 * share: then the flights of the same shuttle before and after it decide.
 */

/** own shuttles are hit at most this far outside the lines, beside and behind the court (m) ... */
const HIT_X = 0.5;
const HIT_Y = 1.5;
/** ... and come down at most this far outside */
const DOWN = 2;
/** a flight counts as foreign when it lies this much further out (m) ... */
const OUT = 0.5;
/** closer to the edge of all that than this (m) it could be the neighbours' as well */
const BORDER = 1;
/** a flight whose place is uncertain, but this far out (m), only stays when it hangs on one of ours ... */
const FAR = 2;
/** ... within this time (1/30 s) and over at most so many flights */
const HANGS = 30;
const LINKS = 3;
/** ... and fits this much worse on our court (squares of errors in units of the usual error) */
const WORSE = 10;
/** shorter flights (points) don't tell where they are */
const SHORT = 6;
/** flights that follow each other within this time (1/30 s) and distance (px of a picture 1920 wide) are the same shuttle */
const NEXT = 3;
const NEAR = 60;
/** spots this close to a foreign flight belong to it (px of a picture 1920 wide) */
const SAME = 12;
/** at most this many shuttles are taken out one after the other */
const ROUNDS = 8;

/** border = fits on our court, but close to its edge; outside = no good fit, but the place is far from our court */
type Verdict = 'ours' | 'border' | 'foreign' | 'outside' | 'unsure';

const CENTRE: Hint = { pos: { x: COURT_W / 2, y: NET_Y }, off: 10, z: 2, offZ: 3 };
/** where the search for the real place begins: both halves of our court, then around it (m) */
const HERE = [3.5, 10];
const AROUND: [number, number][] = [
  [-4, 3.5],
  [-4, 10],
  [-11, NET_Y],
  [10, 3.5],
  [10, 10],
  [17, NET_Y],
  [3, -8],
  [3, 21],
];

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const within = (p: Pt, x: number, y: number): Pt => ({ x: clamp(p.x, -x, COURT_W + x), y: clamp(p.y, -y, COURT_L + y) });
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/** Was this flight (n frames long) played on our court? */
function judge(seen: Seen[], n: number, fps: number, scale: number): Verdict {
  const from = (x: number, y: number) =>
    fitTrajectory(seen, n, fps, scale, CENTRE, null, { start: [x, y, 2], v: [0, 0, 3], at: new Float64Array(0), fits: 0, cost: 0 });
  const good = (tr: Trajectory) => tr.fits >= 0.85 && tr.cost < 3 + 0.6 * seen.length;
  let best: Trajectory | null = null;
  const better = (tr: Trajectory | null) => {
    if (tr && (!best || tr.cost < best.cost)) best = tr;
  };
  const ends = (tr: Trajectory) => [
    { x: tr.start[0], y: tr.start[1] },
    { x: tr.at[4 * n], y: tr.at[4 * n + 1] },
  ];
  const out = (tr: Trajectory, less = 0) => {
    const [a, b] = ends(tr);
    return Math.max(dist(a, within(a, HIT_X - less, HIT_Y - less)), dist(b, within(b, DOWN - less, DOWN - less)));
  };
  for (const y of HERE) better(from(COURT_W / 2, y));
  if (best && good(best) && out(best) === 0) return out(best, BORDER) === 0 ? 'ours' : 'border';
  for (const [x, y] of AROUND) better(from(x, y));
  if (!best) return 'unsure';
  const unclear = out(best) > FAR ? 'outside' : 'unsure';
  if (!good(best) || out(best) < OUT) return unclear;
  // the best flight that begins and ends at the closest possible places of our court
  const [a, b] = ends(best);
  const hint = (pos: Pt): Hint => ({ pos, off: 0.3, z: 2, offZ: 3 });
  const here = [null, best].map((near) => fitTrajectory(seen, n, fps, scale, hint(within(a, HIT_X, HIT_Y)), hint(within(b, DOWN, DOWN)), near)?.cost ?? Infinity);
  return Math.min(...here) - (best as Trajectory).cost > WORSE ? 'foreign' : unclear;
}

/** The path of our own shuttle. `frames` = frame of every picture; without a usable calibration nothing is left out. */
export async function ownPath(
  spots: Spot[][],
  frames: number[],
  fps: number,
  court: Court,
  W: number,
  H: number,
  pause: (done: number) => Promise<void> | void,
): Promise<(Pt | null)[]> {
  const unit = 30 / fps;
  const dt = frames.length > 1 ? (frames[1] - frames[0]) * unit : 1;
  const scale = W / 1920;
  const cameras = new Map<Calib | null, Camera | null>([[null, null]]);
  const cameraAt = (f: number) => {
    const calib = court.at(f);
    let c = cameras.get(calib);
    if (c === undefined) cameras.set(calib, (c = cameraOf(calib!, W, H)));
    return c;
  };
  const verdicts = new Map<string, Verdict>();
  let left = spots;
  for (let round = 0; ; round++) {
    const path = bestPath(left, dt, W);
    if (round === ROUNDS || !cameraAt(frames[0])) return path;
    /** pictures in which the shuttle was found, and the points in the picture that the court points were set in */
    const at = path.flatMap((p, i) => (p ? [i] : []));
    const points = at.map((i): PathPoint => {
      const q = court.toBase(frames[i], path[i]!);
      return { t: frames[i] * unit, x: q.x / scale, y: q.y / scale };
    });
    const flights = await split(points, (done) => pause((round + done / 2) / ROUNDS));
    const list: { flight: Flight; on: number[]; verdict: Verdict }[] = [];
    let k = 0;
    for (const flight of flights) {
      const on: number[] = [];
      for (; k < at.length && points[k].t <= flight.t1; k++) if (points[k].t >= flight.on0 && points[k].t <= flight.on1) on.push(k);
      if (!on.length) continue;
      const id = on.map((j) => `${at[j]}:${points[j].x.toFixed()}`).join();
      let verdict = verdicts.get(id);
      if (!verdict) {
        await pause((round + 0.5 + k / at.length / 2) / ROUNDS);
        const f0 = frames[at[on[0]]];
        const seen = on.flatMap((j): Seen[] => {
          const camera = cameraAt(frames[at[j]]);
          return camera ? [{ f: frames[at[j]] - f0, ...path[at[j]]!, camera }] : [];
        });
        verdict = seen.length < SHORT ? 'unsure' : judge(seen, seen[seen.length - 1].f, fps, scale);
        verdicts.set(id, verdict);
      }
      list.push({ flight, on, verdict });
    }
    /** flights i and i + 1 are the same shuttle, seen again within this time */
    const same = (i: number, within: number) => {
      if (i < 0 || i + 1 >= list.length) return false;
      const p = points[list[i].on[list[i].on.length - 1]];
      const q = points[list[i + 1].on[0]];
      return q.t - p.t <= within && dist(p, q) < NEAR * Math.max(1, q.t - p.t);
    };
    // one shuttle after the other: what follows a foreign flight without a break is foreign too, unless it is clearly ours
    const follows = (i: number, before: number, after: number) => {
      const { verdict } = list[i];
      if (verdict === 'ours' || verdict === 'foreign' || list[before]?.verdict !== 'foreign' || !same(Math.min(i, before), NEXT)) return;
      if (verdict !== 'border' || list[after]?.verdict !== 'ours' || !same(Math.min(i, after), NEXT)) list[i].verdict = 'foreign';
    };
    for (let i = 1; i < list.length; i++) follows(i, i - 1, i + 1);
    for (let i = list.length - 2; i >= 0; i--) follows(i, i + 1, i - 1);
    // with several shuttles still in the path a flight can be put together from two of them: these come last
    if (!list.some((l) => l.verdict === 'foreign')) {
      let hangs = list.map((l) => l.verdict === 'ours' || l.verdict === 'border');
      for (let n = 0; n < LINKS; n++) hangs = hangs.map((h, i) => h || (hangs[i - 1] && same(i - 1, HANGS)) || (hangs[i + 1] && same(i, HANGS)));
      list.forEach((l, i) => {
        if (l.verdict === 'outside' && !hangs[i]) l.verdict = 'foreign';
      });
    }

    const gone = new Map<number, Pt>();
    for (const l of list) if (l.verdict === 'foreign') for (const j of l.on) gone.set(at[j], path[at[j]]!);
    if (!gone.size) return path;
    left = left.map((all, i) => {
      const p = gone.get(i);
      return p ? all.filter((s) => dist(s, p) > SAME * scale) : all;
    });
  }
}
