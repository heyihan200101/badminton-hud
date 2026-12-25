import type { Detection, Pt } from '../types';
import { COURT_L, COURT_W, NET_Y } from '../calibration/court';
import { isVisible, pxPerMeter, toCourt, type Calib } from '../calibration/calib';
import type { Court } from '../calibration/moves';
import { assign } from './assign';
import { blend, likeness, type Look } from './appearance';
import { iou } from './boxes';
import { COAST_S, carry, clampSpeed, coast, type Observation } from './coast';

export interface Seed {
  pos: Pt;
  /** frame at which this position was last known to be right */
  f: number;
}

/** A detected person, with what the picture says about them. */
export interface Candidate {
  box: Detection;
  feet: Pt;
  court: Pt;
  h: number;
  score: number;
  look: Look;
  /** on the court or within the margin around it */
  inside: boolean;
  /** passes right in front of the camera: far too big for a player at this place */
  close: boolean;
  /** goes on below the picture */
  below: boolean;
  /** the feet can't be seen (behind somebody else, or below the picture) */
  noFeet: boolean;
  /** nobody else overlaps: good for learning the clothes */
  clean: boolean;
}

/** One person being followed: a player, or anybody else in the picture. feet, box and hpx are px in the latest picture. */
interface Track {
  obs: Observation[];
  firstF: number;
  lastF: number;
  pos: Pt;
  vel: Pt;
  feet: Pt;
  box: Detection;
  /** body height in px at the last full view, and when that was (-Infinity: never) */
  hpx: number;
  fullF: number;
  /** body height standing upright, in metres on the calibration's scale */
  tall: number;
  /** current clothes */
  look: Look;
  inside: boolean;
}

interface Player {
  track: Track | null;
  /** last known place while there is no track */
  seed: Seed | null;
  /** side of the net (-1 / 1), 0 = not known yet */
  side: number;
  /** what this player wears; learned slowly, so a short mix-up doesn't spoil it */
  home: Look;
  /** seconds of clear view that went into it */
  homeS: number;
}

/** Growing evidence that two tracks carry each other's label. */
interface Doubt {
  sum: number;
  /** last frame at which the labels still looked right */
  okF: number;
}

/** completely different clothes cost as much as this many metres of movement */
const LOOK_WEIGHT = 3;
/** how far off (metres) the expected place usually is: at once, and more per second out of sight */
const STEADY = 0.6;
const SPREAD = 2;
/** cost of a different body height (natural logarithm of the ratio) */
const SIZE_WEIGHT = 1;
/** cost of leaving a person seen a moment ago without a match */
const MISS_PLAYER = 4;
const MISS_OTHER = 3;
/** likeness assumed when the clothes can't be compared */
const UNKNOWN = 0.6;
/** this unlike, and not in the same place: somebody else */
const STRANGER = 0.45;
/** a lost player is only picked up again if the clothes match this well ... */
const SAME = 0.65;
/** ... which matters less after a long time (new shirt, other light) */
const RELAX_S = 3;
const FORGET_S = 6;
/** two lost players look about equally like the person found: wait this long before deciding */
const UNSURE_S = 1;
const UNSURE = 0.07;
/** two players dressed this alike can't be told apart by their clothes */
const TWINS = 0.85;
/** how long the body height is trusted when the feet are hidden */
const NO_FEET_S = 5;
const OTHER_S = 0.7;
const VEL_TAU_S = 0.15;
/** players move slower than this (m/s) */
const MAX_RUN = 6;
/** nobody gets this much taller */
const TOO_TALL = 1.4;
/** this close to the net the side is ambiguous */
const NET_TOL = 0.5;
/** labels are exchanged when the clothes say so this clearly: likeness difference times seconds */
const SWAP_SUM = 0.17;
/** likeness differences below this are noise (e.g. partners in the same outfit) */
const SWAP_MIN = 0.04;
/** nobody was placed by the user: watch this long at most before deciding who the players are */
export const WATCH_S = 1;
/** time constants for learning clothes: those of a track, and those a player normally wears */
const LOOK_TAU_S = 0.6;
const HOME_TAU_S = 5;
const HOME_SLOW_S = 20;
/** the first look at a player counts as right for this long */
const HOME_FIRST_S = 1;

const sideOf = (p: Pt) => (Math.abs(p.y - NET_Y) > NET_TOL ? Math.sign(p.y - NET_Y) : 0);
/** metres outside the outer court lines, 0 inside */
const outside = (p: Pt) => Math.max(0, -p.x, p.x - COURT_W, -p.y, p.y - COURT_L);
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Follows everybody in the picture and keeps the labels P1..Pn on the players.
 *
 * - People who are not players get tracks of their own. A passer-by is then already "taken" when a
 *   player disappears behind them, and the player's ring waits instead of jumping over.
 * - A lost player is only picked up again by somebody who could have run there and wears the same clothes.
 * - Labels that were exchanged anyway (players crossing, or a ring that went along with somebody) are
 *   noticed by the clothes and put right from the moment they went wrong.
 */
export class CourtTracker {
  readonly players: Player[];
  private others: Track[] = [];
  private doubts = new Map<string, Doubt>();
  private court: Court;
  /** calibration for the latest picture */
  private calib: Calib | null = null;
  private fps: number;
  private watchS: number;
  private firstF: number | null = null;
  private prevF: number | null = null;
  /** seconds since the last update */
  private step = 0;

  constructor(n: number, fps: number, court: Court, seeds: (Seed | null)[] = [], watchS = WATCH_S) {
    this.fps = fps;
    this.watchS = watchS;
    this.court = court;
    this.players = Array.from({ length: n }, (_, i) => ({
      track: null,
      seed: seeds[i] ?? null,
      side: seeds[i] ? sideOf(seeds[i].pos) : 0,
      home: {},
      homeS: 0,
    }));
  }

  /** Sightings of player i so far. */
  sightings = (i: number): Observation[] => this.players[i].track?.obs ?? [];

  private scale = (court: Pt) => (this.calib && isVisible(this.calib, court) ? pxPerMeter(this.calib, court) : NaN);

  /**
   * Where a person is standing. When the feet are hidden the box ends too high, which looks like
   * standing far away: then the body height from the last full view tells where the feet must be.
   */
  private place(t: Track, c: Candidate, f: number): { feet: Pt; court: Pt; h: number; full: boolean } {
    const seen = { feet: c.feet, court: c.court, h: c.h, full: !c.noFeet };
    if ((f - t.fullF) / this.fps > NO_FEET_S || c.h > 0.9 * t.hpx) return seen;
    // the bottom of the box jumped up while the head stayed where it was
    const lost = t.feet.y - c.feet.y;
    const cut = !c.clean && (f - t.lastF) / this.fps < 0.25 && lost > 0.18 * t.hpx && Math.abs(t.feet.y - t.hpx - c.box.y) < 0.5 * lost;
    if (!c.noFeet && !cut) return seen;
    const feet = { x: c.feet.x, y: c.box.y + t.hpx };
    return { feet, court: this.calib ? toCourt(this.calib, feet) : this.court.toBase(f, feet), h: t.hpx, full: false };
  }

  /** Likeness of a person to a track; players are also compared with what they normally wear. */
  private alike(t: Track, c: Candidate, home?: Look): number {
    const now = likeness(t.look, c.look);
    const usual = home && likeness(home, c.look);
    if (now === undefined) return usual ?? UNKNOWN;
    return usual === undefined ? now : Math.max(now, usual);
  }

  /** Cost of `c` being the person of track `t`, which was seen a moment ago. */
  private cost(t: Track, c: Candidate, f: number, home?: Look): number {
    const dt = (f - t.lastF) / this.fps;
    const p = this.place(t, c, f);
    // image distance in body heights: the only measure outside the court, where the floor scale means nothing
    const image = (dist(p.feet, t.feet) / t.hpx) * 1.75;
    let d = image;
    if (c.inside && t.inside) {
      d = dist(p.court, coast(t.pos, t.vel, dt));
      // a jump lifts the feet, which throws the floor position far back: about the same size, straight up or down
      const dx = Math.abs(p.feet.x - t.feet.x);
      const jump = p.h > t.hpx * 0.75 && p.h < t.hpx / 0.75 && dx < 0.5 * t.hpx && Math.abs(p.feet.y - t.feet.y) < t.hpx;
      if (jump) d = Math.min(d, image);
      const s = this.scale(p.court);
      if (Number.isFinite(s) && t.tall > 0 && p.h > TOO_TALL * t.tall * s) return Infinity;
    }
    if (d > 1.2 + MAX_RUN * dt) return Infinity;
    const same = this.alike(t, c, home);
    if (same < STRANGER && iou(t.box, c.box) < 0.3) return Infinity;
    // somebody seen just now can hardly have moved, somebody lost for a while may have
    const near = d / (STEADY + SPREAD * dt);
    return near + SIZE_WEIGHT * Math.abs(Math.log(p.h / t.hpx)) + LOOK_WEIGHT * (1 - same);
  }

  private start(c: Candidate, f: number): Track {
    const s = c.inside ? this.scale(c.court) : NaN;
    return {
      obs: [{ f, court: c.court, feet: c.feet, h: c.h }],
      firstF: f,
      lastF: f,
      pos: c.court,
      vel: { x: 0, y: 0 },
      feet: c.feet,
      box: c.box,
      hpx: c.h,
      fullF: c.noFeet ? -Infinity : f,
      tall: Number.isFinite(s) ? c.h / s : 0,
      look: c.look,
      inside: c.inside,
    };
  }

  private follow(t: Track, c: Candidate, f: number) {
    const dt = (f - t.lastF) / this.fps;
    const p = this.place(t, c, f);
    const a = 1 - Math.exp(-dt / VEL_TAU_S);
    t.vel = clampSpeed({
      x: t.vel.x + a * ((p.court.x - t.pos.x) / dt - t.vel.x),
      y: t.vel.y + a * ((p.court.y - t.pos.y) / dt - t.vel.y),
    });
    t.obs.push({ f, court: p.court, feet: p.feet, h: p.h });
    t.pos = p.court;
    t.feet = p.feet;
    t.box = c.box;
    t.lastF = f;
    t.inside = c.inside;
    if (p.full) {
      t.hpx = p.h;
      t.fullF = f;
      const s = this.scale(p.court);
      // grows quickly, shrinks slowly: bending down is not getting smaller
      if (Number.isFinite(s) && c.inside) t.tall += (1 - Math.exp(-this.step / (p.h / s > t.tall ? 0.2 : 5))) * (p.h / s - t.tall);
    }
    if (c.clean) t.look = blend(t.look, c.look, 1 - Math.exp(-this.step / LOOK_TAU_S));
  }

  /** The camera was moved since the last picture: everybody remembered is at another place in this one. */
  private shift(from: number, to: number) {
    for (const t of [...this.players.flatMap((pl) => pl.track ?? []), ...this.others]) {
      const { feet, k } = carry(this.court, from, to, t.feet);
      if (feet === t.feet) continue;
      t.box = { ...t.box, x: feet.x + (t.box.x - t.feet.x) * k, y: feet.y + (t.box.y - t.feet.y) * k, w: t.box.w * k, h: t.box.h * k };
      t.feet = feet;
      t.hpx *= k;
    }
  }

  update(f: number, cands: Candidate[]) {
    const age = (t: Track) => (f - t.lastF) / this.fps;
    this.calib = this.court.at(f);
    if (this.prevF !== null) this.shift(this.prevF, f);
    this.step = this.prevF === null ? 1 / this.fps : (f - this.prevF) / this.fps;
    this.prevF = f;
    this.firstF ??= f;
    this.others = this.others.filter((t) => age(t) <= OTHER_S);

    // 1. everybody seen a moment ago, players and others alike, finds their match in one go
    const live: { t: Track; pl?: Player }[] = [
      ...this.players.flatMap((pl) => (pl.track && age(pl.track) <= COAST_S ? [{ t: pl.track, pl }] : [])),
      ...this.others.map((t) => ({ t })),
    ];
    const found = assign(
      live.map(({ t, pl }) => cands.map((c) => (pl && (c.close || !c.inside) ? Infinity : this.cost(t, c, f, pl?.home)))),
      cands.length,
      (i) => (live[i].pl ? MISS_PLAYER : MISS_OTHER),
    );
    const of = new Map<Track, Candidate>();
    live.forEach(({ t }, i) => {
      if (found[i] < 0) return;
      of.set(t, cands[found[i]]);
      this.follow(t, cands[found[i]], f);
    });
    // 2. everybody else is new
    cands.forEach((c, i) => {
      if (found.includes(i)) return;
      const t = this.start(c, f);
      this.others.push(t);
      of.set(t, c);
    });

    this.pickUp(f, of);
    this.learn(of);
    this.checkLabels(f, of);
  }

  /** Give the players without a current sighting one of the unlabelled people, if it can be them. */
  private pickUp(f: number, of: Map<Track, Candidate>) {
    const free = this.others.filter((t) => t.lastF === f && t.inside && !of.get(t)!.close);
    if (!free.length) return;
    const take = (pl: Player, t: Track) => {
      const before = pl.track?.obs ?? [];
      const last = before.at(-1)?.f ?? -Infinity;
      const c = of.get(t)!;
      const old = pl.track;
      pl.track = { ...t, obs: [...before, ...t.obs.filter((o) => o.f > last)], tall: Math.max(t.tall, old?.tall ?? 0) };
      if (old && t.fullF < 0) {
        // the feet are still hidden: go by the body height known from before
        pl.track.hpx = old.hpx;
        pl.track.fullF = old.fullF;
        const p = this.place(pl.track, c, f);
        pl.track.obs = [...before, { f, court: p.court, feet: p.feet, h: p.h }];
        pl.track.pos = p.court;
        pl.track.feet = p.feet;
      }
      of.set(pl.track, c);
      of.delete(t);
      this.others = this.others.filter((o) => o !== t);
      free.splice(free.indexOf(t), 1);
    };

    // players seen before (or placed by the user)
    const lost = this.players.filter((pl) => (pl.track ? pl.track.lastF < f : pl.seed !== null));
    const lastOf = (pl: Player) => pl.track?.lastF ?? pl.seed!.f;
    const like = (pl: Player, t: Track) => likeness(pl.home, t.look);
    /** partners in the same outfit: waiting for a better look won't help */
    const alikeOutfits = (a: Player, b: Player) => (likeness(a.home, b.home) ?? 1) > TWINS;
    const cost = (pl: Player, t: Track) => {
      const gone = (f - lastOf(pl)) / this.fps;
      // both were in the picture at the same time: two people
      if (pl.track && t.firstF <= pl.track.lastF && gone < FORGET_S) return Infinity;
      // somebody in front of the camera, cut off by the picture: only if the player was standing there too
      if (of.get(t)!.below && pl.track && Math.abs(pl.track.feet.y - t.feet.y) > 0.3 * t.hpx) return Infinity;
      const other = sideOf(t.pos);
      const wrongSide = pl.side !== 0 && other !== 0 && other !== pl.side;
      if (wrongSide && gone < FORGET_S) return Infinity;
      const dt = Math.max(0, (t.firstF - lastOf(pl)) / this.fps);
      const from = pl.track ? coast(pl.track.pos, pl.track.vel, dt) : pl.seed!.pos;
      const d = dist(from, t.obs[0].court);
      // a place guessed while the feet were hidden can be a few metres off
      const guessed = pl.track && pl.track.fullF < pl.track.lastF ? 3 : 0;
      if (gone < FORGET_S && d > 1.2 + guessed + MAX_RUN * dt) return Infinity;
      const known = like(pl, t);
      const same = known ?? UNKNOWN;
      const seen = (f - t.firstF) / this.fps;
      const need = gone < RELAX_S ? SAME : gone < FORGET_S ? SAME - 0.12 : 0;
      if (known !== undefined && same < need) return Infinity;
      // after a long time anybody who stays on the court will do
      if (gone >= FORGET_S && same < SAME - 0.12 && (seen < 1.5 || outside(t.pos) > 0)) return Infinity;
      // could just as well be another lost player: wait and see
      const rival = (o: Player) => o !== pl && o.side === pl.side && !alikeOutfits(o, pl) && Math.abs((like(o, t) ?? UNKNOWN) - same) < UNSURE;
      if (known !== undefined && pl.track && seen < UNSURE_S && lost.some(rival)) return Infinity;
      return 0.5 * Math.min(d, 6) + 2 * LOOK_WEIGHT * (1 - same) + (wrongSide ? 100 : 0);
    };
    const now = [...free];
    assign(
      lost.map((pl) => now.map((t) => cost(pl, t))),
      now.length,
      () => 1000,
    ).forEach((j, i) => j >= 0 && take(lost[i], now[j]));

    // players never seen so far take the remaining people, those inside the lines first
    // (a bystander next to the net post is often detected too)
    const n = this.players.length;
    const likely = (list: Track[]) => list.sort((a, b) => outside(a.pos) - outside(b.pos) || of.get(b)!.score - of.get(a)!.score);
    if (this.players.every((pl) => !pl.track && !pl.seed)) {
      // nobody placed: half the players on each side of the net, numbered far side first, left to right
      const far = likely(free.filter((t) => t.pos.y <= NET_Y));
      const near = likely(free.filter((t) => t.pos.y > NET_Y));
      // wait until both sides are complete; what was seen of everybody meanwhile is kept
      const complete = [far, near].every((side) => side.filter((t) => outside(t.pos) === 0).length >= n / 2);
      if (this.calib && !complete && (f - this.firstF!) / this.fps < this.watchS) return;
      const nFar = Math.min(far.length, Math.max(Math.floor(n / 2), n - near.length));
      const byX = (a: Track, b: Track) => a.pos.x - b.pos.x;
      [...far.slice(0, nFar).sort(byX), ...near.slice(0, n - nFar).sort(byX)].forEach((t, i) => take(this.players[i], t));
    } else {
      for (const pl of this.players) {
        if (pl.track || pl.seed) continue;
        // the team that is not complete yet; somebody outside the lines may just be passing
        const team = (t: Track) => this.players.filter((o) => o.track && sideOf(o.track.pos) === sideOf(t.pos)).length;
        const sure = (t: Track) => (f - t.firstF) / this.fps >= (team(t) < n / 2 ? (outside(t.pos) > 0 ? this.watchS : 0) : FORGET_S);
        const pick = likely(this.calib ? free.filter(sure) : [...free])[0];
        if (pick) take(pl, pick);
      }
    }
  }

  /** Remember sides and clothes. */
  private learn(of: Map<Track, Candidate>) {
    for (const pl of this.players) {
      const c = pl.track && of.get(pl.track);
      if (!c) continue;
      if (pl.track!.fullF === pl.track!.lastF) pl.side = sideOf(pl.track!.pos) || pl.side;
      if (!c.clean) continue;
      pl.homeS += this.step;
      if (pl.homeS <= HOME_FIRST_S) {
        pl.home = blend(pl.home, c.look, Math.min(1, this.step / pl.homeS));
        continue;
      }
      const same = likeness(pl.home, c.look) ?? UNKNOWN;
      // looks like one of the others: perhaps the label is wrong, so don't learn from it
      if (this.players.some((o) => o !== pl && (likeness(o.home, c.look) ?? 0) > same - SWAP_MIN)) continue;
      pl.home = blend(pl.home, c.look, 1 - Math.exp(-this.step / (same < SAME ? HOME_SLOW_S : HOME_TAU_S)));
    }
  }

  /** Compare the clothes of everybody in clear view with the labels, and exchange labels that are wrong. */
  private checkLabels(f: number, of: Map<Track, Candidate>) {
    const clear = (t: Track | null) => {
      const c = t && of.get(t);
      return c && c.clean && !c.close && c.inside ? c.look : null;
    };
    /** `fine`: only one of the two is in clear view, and that one has the right label */
    const watch = (key: string, e: number | null, fine = false): Doubt | null => {
      const d = this.doubts.get(key) ?? { sum: 0, okF: f };
      this.doubts.set(key, d);
      if (e === null) {
        if (fine && d.sum === 0) d.okF = f;
        return null;
      }
      d.sum = Math.max(0, d.sum + (e - SWAP_MIN) * this.step);
      if (d.sum === 0) d.okF = f;
      return d.sum > SWAP_SUM ? d : null;
    };
    const exchange = (a: Track, b: Track, okF: number) => {
      const late = (t: Track) => t.obs.filter((o) => o.f > okF);
      const early = (t: Track) => t.obs.filter((o) => o.f <= okF);
      return [
        { ...b, obs: [...early(a), ...late(b)], firstF: a.firstF },
        { ...a, obs: [...early(b), ...late(a)], firstF: b.firstF },
      ];
    };
    const forget = (i: number) => {
      for (const k of [...this.doubts.keys()]) if (k.split(':').includes(String(i))) this.doubts.delete(k);
    };
    for (let i = 0; i < this.players.length; i++) {
      const a = this.players[i];
      if (a.homeS < HOME_FIRST_S) continue;
      const la = clear(a.track);
      for (let j = i + 1; j < this.players.length; j++) {
        const b = this.players[j];
        if (b.homeS < HOME_FIRST_S) continue;
        const lb = clear(b.track);
        const sim = (h: Look, l: Look) => likeness(h, l) ?? UNKNOWN;
        /** how much better the label of the other one would fit */
        const ea = la && sim(b.home, la) - sim(a.home, la);
        const eb = lb && sim(a.home, lb) - sim(b.home, lb);
        const d = watch(`${i}:${j}`, ea !== null && eb !== null ? (ea + eb) / 2 : null, (ea ?? eb ?? 0) < -SWAP_MIN);
        if (!d) continue;
        [a.track, b.track] = exchange(a.track!, b.track!, d.okF);
        [a.side, b.side] = [sideOf(a.track.pos) || b.side, sideOf(b.track.pos) || a.side];
        this.onSwap?.(f, d.okF, i, j);
        forget(i);
        forget(j);
        return;
      }
      if (!la) continue;
      // a ring that went along with somebody else, while the player is still there without a label
      const own = likeness(a.home, la) ?? UNKNOWN;
      for (const t of this.others) {
        const lt = t.lastF === f ? clear(t) : null;
        const same = lt && likeness(a.home, lt);
        const key = `${i}:o${t.firstF}/${Math.round(t.obs[0].feet.x)}`;
        const d = watch(key, same === null || same === undefined ? null : same - own - 0.08);
        if (!d) continue;
        const [mine, theirs] = exchange(a.track!, t, d.okF);
        a.track = mine;
        this.others = this.others.map((o) => (o === t ? theirs : o));
        this.onSwap?.(f, d.okF, i, -1);
        forget(i);
        return;
      }
    }
  }

  /** for tests: called when labels are exchanged (player j = -1: an unlabelled person) */
  onSwap?: (f: number, since: number, i: number, j: number) => void;
}
