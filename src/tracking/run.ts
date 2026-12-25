import type { Detection, Key, Project, Pt } from '../types';
import { isVisible, pxPerMeter, toCourt, toImg, type Calib } from '../calibration/calib';
import { COURT_L, COURT_W } from '../calibration/court';
import type { Court } from '../calibration/moves';
import { lastKeyIndex, samplePlayer } from '../analysis/interp';
import { openReader, type Source } from '../video/reader';
import { createPersonDetector, type PersonDetector } from './detector';
import { abortable, modelIdle, modelRun, toError } from './job';
import type { Compute } from './session';
import { makeTiles, type Rect, type Tile } from './tiles';
import { QUALITY, type Quality } from './presets';
import { lookOf } from './appearance';
import { describe } from './people';
import { CourtTracker, WATCH_S, type Seed } from './tracker';
import { bridgeTrack, type Observation } from './coast';
import { sortKeys } from '../data/project';
import { t, type Msg } from '../i18n';

export interface TrackOptions {
  startF: number;
  endF: number;
  stride: number;
  quality: Quality;
  compute: Compute;
  minScore: number;
  /** metres around the court in which a person counts as a player */
  margin: number;
}

export interface TrackProgress {
  f: number;
  done: number;
  total: number;
  detections: Detection[];
  /** picture f; stays as it is until the next report */
  picture: HTMLCanvasElement;
  /** seconds per processed frame (running average) */
  secPerFrame: number;
  detector: string;
}

export interface TrackResult {
  keys: Key[][];
  /** set when tracking had to stop early; the keys up to that point are still valid */
  error: Error | null;
}

/** pictures whose people are being looked for while the tracker still works on the one before */
const AHEAD = 1;

/** A picture whose people are being looked for. */
interface Look {
  people: Promise<Detection[]>;
  by: PersonDetector;
  /** small copy for the clothing colours */
  small: ImageData;
  picture: HTMLCanvasElement;
}

/** while the camera is being moved, the detection region only follows in steps of this many px */
const ROI_SLACK = 8;

/** How far the edges of a region have moved at most. */
const movedBy = (a: Rect, b: Rect) =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.x + a.w - b.x - b.w), Math.abs(a.y + a.h - b.y - b.h));

/** Region of the frame that can contain players: the projected court plus a margin and body height. */
export function courtRoi(calib: Calib | null, W: number, H: number, margin: number): Rect {
  if (!calib) return { x: 0, y: 0, w: W, h: H };
  const pts: Pt[] = [];
  for (const [cx, cy] of [
    [-margin, -margin],
    [COURT_W + margin, -margin],
    [COURT_W + margin, COURT_L + margin],
    [-margin, COURT_L + margin],
  ]) {
    const c = { x: cx, y: cy };
    if (!isVisible(calib, c)) return { x: 0, y: 0, w: W, h: H };
    const p = toImg(calib, c);
    pts.push(p);
    const s = pxPerMeter(calib, c);
    if (Number.isFinite(s)) pts.push({ x: p.x, y: p.y - s * 2.3 });
  }
  const x0 = Math.max(0, Math.min(...pts.map((p) => p.x)));
  const y0 = Math.max(0, Math.min(...pts.map((p) => p.y)));
  const x1 = Math.min(W, Math.max(...pts.map((p) => p.x)));
  const y1 = Math.min(H, Math.max(...pts.map((p) => p.y)));
  if (x1 - x0 < 32 || y1 - y0 < 32) return { x: 0, y: 0, w: W, h: H };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Detect + track players over a frame range. Returns new key lists per player;
 * existing keys inside the analysed range are replaced, keys outside it are kept.
 */
export async function runTracking(
  source: Source,
  project: Project,
  court: Court,
  opts: TrackOptions,
  onProgress: (p: TrackProgress) => void,
  onStage: (message: Msg) => void,
  signal: AbortSignal,
): Promise<TrackResult> {
  const preset = QUALITY[opts.quality];
  let { compute } = opts;
  if (preset.engine === 'mediapipe' && compute === 'npu') compute = 'gpu';
  onStage([compute === 'npu' ? 'tr.loadingNpu' : 'tr.loadingModel', { model: t(`quality.${opts.quality}`), dev: compute.toUpperCase() }]);
  await abortable(modelIdle(), signal);
  let detector = await abortable(createPersonDetector(preset, compute), signal);
  onStage(['tr.first']);
  const reader = await openReader(source, project.fps, signal);
  const { width: W, height: H } = reader;
  let roi: Rect | null = null;
  let tiles: Tile[] = [];
  const newCanvas = (w: number, h: number) => Object.assign(document.createElement('canvas'), { width: w, height: h });
  const histScale = Math.min(1, 960 / W);
  const frameCanvas = newCanvas(Math.round(W * histScale), Math.round(H * histScale));
  const frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true })!;
  // one picture is on screen, the others are under way
  const pictures = Array.from({ length: AHEAD + 2 }, () => newCanvas(W, H));
  let taken = 0;

  // one picture at a time is read; its people are looked for while the next one is being read
  let reading: Promise<unknown> = Promise.resolve();
  const look = (f: number): Promise<Look> => {
    const p = reading.then(async (): Promise<Look> => {
      const now = courtRoi(court.at(f), W, H, opts.margin);
      if (!roi || movedBy(roi, now) > ROI_SLACK) {
        roi = now;
        tiles = makeTiles(roi, preset.passes);
      }
      const source = await reader.at(f);
      const picture = pictures[taken++ % pictures.length];
      picture.getContext('2d')!.drawImage(source, 0, 0, W, H);
      frameCtx.drawImage(source, 0, 0, frameCanvas.width, frameCanvas.height);
      const people = modelRun(detector.detect(source, W, H, tiles, opts.minScore, signal), signal);
      people.catch(() => undefined); // reported when its turn comes
      return { people, by: detector, small: frameCtx.getImageData(0, 0, frameCanvas.width, frameCanvas.height), picture };
    });
    p.catch(() => undefined);
    reading = p.catch(() => undefined);
    return p;
  };
  /** The people in a picture; if a device fails, try the next one: NPU, GPU, CPU. */
  const peopleIn = async (f: number, first: Promise<Look>): Promise<Look & { dets: Detection[] }> => {
    const l = await first;
    try {
      return { ...l, dets: await l.people };
    } catch (err) {
      if (signal.aborted) throw err;
      // pictures that were under way when the device failed fail as well
      if (l.by === detector) {
        if (compute === 'cpu') throw err;
        const next: Compute = compute === 'npu' ? 'gpu' : 'cpu';
        console.warn(`detection failed on the ${compute}, trying the ${next}`, err);
        compute = next;
        detector = await abortable(createPersonDetector(preset, compute), signal);
      }
      return peopleIn(f, look(f));
    }
  };
  const n = project.numPlayers;

  // seed slots with whatever the user already placed at the start frame (keeps their IDs)
  const seed = project.players.slice(0, n).map((pl): Seed | null => {
    const i = lastKeyIndex(pl.keys, opts.startF);
    if (i < 0) return null;
    // the camera may have been moved between these two keys
    const near = pl.keys.slice(i, i + 2).map((k) => ({ ...k, ...court.toBase(k.f, k) }));
    const s = samplePlayer(near, opts.startF);
    if (!s) return null;
    // the further away the nearest key, the less certain the position
    const next = near[1];
    const age = Math.min(opts.startF - near[0].f, next && !next.hidden ? next.f - opts.startF : Infinity);
    return { pos: court.base ? toCourt(court.base, s) : { x: s.x, y: s.y }, f: opts.startF - age };
  });
  const tracker = new CourtTracker(n, project.fps, court, seed, Math.min(WATCH_S, (opts.endF - opts.startF) / project.fps / 2));
  const total = Math.floor((opts.endF - opts.startF) / opts.stride) + 1;
  let done = 0;
  let error: Error | null = null;
  const t0 = performance.now();

  const looks: Promise<Look>[] = [];
  for (let f = opts.startF, asked = f; f <= opts.endF; f += opts.stride) {
    if (signal.aborted) break;
    for (; asked <= Math.min(opts.endF, f + AHEAD * opts.stride); asked += opts.stride) looks.push(look(asked));
    let seen: Look & { dets: Detection[] };
    try {
      seen = await peopleIn(f, looks.shift()!);
    } catch (err) {
      if (!signal.aborted) error = toError(err);
      break;
    }
    // people outside the court are followed too, so that they are not mistaken for a player
    const people = describe(seen.dets, court, f, opts.margin, H, (d, legs) => lookOf(seen.small, histScale, d, legs));
    tracker.update(f, people);
    done++;
    onProgress({
      f,
      done,
      total,
      detections: people.filter((p) => p.inside).map((p) => p.box),
      picture: seen.picture,
      secPerFrame: (performance.now() - t0) / 1000 / done,
      detector: `${detector.label} · ${detector.backend}`,
    });
  }
  void reading.then(reader.close);

  const lastF = Math.min(opts.endF, opts.startF + (done - 1) * opts.stride);
  const sightings = (i: number): Observation[] => {
    const obs = tracker.sightings(i);
    // a key placed on the start frame counts as a sighting if the detector missed the player there
    const k = project.players[i].keys.find((o) => o.f === opts.startF && !o.hidden && !o.pred);
    if (!k || !seed[i] || obs[0]?.f === opts.startF) return obs;
    return [{ f: k.f, court: seed[i].pos, feet: { x: k.x, y: k.y }, h: k.h }, ...obs];
  };
  const keys = project.players.map((pl, i) => {
    if (i >= n) return pl.keys;
    if (done === 0) return pl.keys;
    const keep = pl.keys.filter((k) => k.f < opts.startF || k.f > lastF);
    const obs = sightings(i);
    const found: Key[] = court.base
      ? bridgeTrack(obs, court, { fps: project.fps, stride: opts.stride, lastF, margin: opts.margin })
      : obs.map((o) => ({ f: o.f, x: o.feet.x, y: o.feet.y, h: o.h }));
    return sortKeys([...keep, ...found]);
  });
  return { keys, error };
}
