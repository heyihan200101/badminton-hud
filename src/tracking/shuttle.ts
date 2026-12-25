import type { Key } from '../types';
import { overCourt } from '../calibration/camera';
import type { Court } from '../calibration/moves';
import { openReader, type Source } from '../video/reader';
import { abortable, modelIdle, modelRun, toError } from './job';
import { backendName, loadModel, type Model } from './session';
import { ownPath } from './ours';
import { heatSpots, pathKeys, type Spot } from './shuttlePath';

/**
 * Automatic shuttle finding with TrackNetV3 (MIT, github.com/qaz812345/TrackNetV3).
 * Input: background picture + 8 consecutive pictures, RGB 0-1, 512x288 -> output: 8 heat maps.
 * The background is the median of many pictures, so the camera must not move.
 */
const W = 512;
const H = 288;
const LEN = 8;
const PLANE = W * H;
const PIC = 3 * PLANE;
/**
 * 27 real channels and an empty one: ONNX Runtime Web 1.31 computes nonsense on WebGPU when the
 * first convolution has 27 input channels (the CPU is right), so the model file was made for 28.
 */
const CHANNELS = 28;
/** the network was trained on about 30 pictures per second */
const NET_FPS = 30;
/** pictures that share one background */
const SEGMENT = 1200;
/** pictures the background is made from (odd: the median is one of them), spread over at least BG_MIN_S */
const BG_PICS = 31;
const BG_MIN_S = 8;
/** pictures read ahead while the network is running (0.4 MB each) */
const AHEAD = 24;

export interface ShuttleOptions {
  startF: number;
  endF: number;
  /** half as many network runs, slightly less accurate */
  fast: boolean;
}

export interface ShuttleProgress {
  f: number;
  done: number;
  total: number;
  /** seconds left, NaN while unknown */
  eta: number;
  device: string;
  /** all pictures are done; the shuttles of other courts are being taken out (share done, 0..1) */
  sorting?: number;
}

export interface ShuttleResult {
  keys: Key[];
  /** last frame that was analysed (startF - 1 if none) */
  lastF: number;
  device: string;
  /** set when finding had to stop early; the keys up to lastF are still valid */
  error: Error | null;
}

let model: Promise<Model> | null = null;

function loadTracknet() {
  if (!model) {
    const options = { freeDimensionOverrides: { height: H, width: W } };
    model = loadModel('tracknet', [1, CHANNELS, H, W], 'npu', { missing: 'err.noShuttleModel', options });
    model.catch(() => (model = null));
  }
  return model;
}

/** Let the page react. Unlike setTimeout this is not slowed down while the tab is in the background. */
export const breathe = () =>
  new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });

/** Reads small pictures: all red values, then green, then blue. */
async function openPictures(source: Source, fps: number, signal: AbortSignal) {
  const reader = await openReader(source, fps, signal);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  const grab = async (f: number) => {
    ctx.drawImage(await reader.at(f), 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    const pic = new Uint8Array(PIC);
    for (let i = 0, j = 0; i < PLANE; i++, j += 4) {
      pic[i] = px[j];
      pic[PLANE + i] = px[j + 1];
      pic[2 * PLANE + i] = px[j + 2];
    }
    return pic;
  };
  return { reader, grab };
}

async function median(pics: Uint8Array[]): Promise<Uint8Array> {
  const out = new Uint8Array(PIC);
  const v = new Uint8Array(pics.length);
  for (let i = 0; i < PIC; i++) {
    for (let k = 0; k < pics.length; k++) v[k] = pics[k][i];
    out[i] = v.sort()[pics.length >> 1];
    if (i % 20000 === 0) await breathe();
  }
  return out;
}

/** Find the shuttle that is played on this court. */
export async function findShuttle(
  source: Source,
  fps: number,
  court: Court,
  o: ShuttleOptions,
  onProgress: (p: ShuttleProgress) => void,
  signal: AbortSignal,
): Promise<ShuttleResult> {
  await abortable(modelIdle(), signal);
  const net = await abortable(loadTracknet(), signal);
  const device = backendName(net.backend);
  const { reader, grab } = await openPictures(source, fps, signal);
  const { width: videoWidth, height: videoHeight, duration } = reader;

  const step = Math.max(1, Math.round(fps / NET_FPS));
  const frames: number[] = [];
  for (let f = o.startF; f <= o.endF; f += step) frames.push(f);
  const n = frames.length;
  /** first picture of every network run; each picture is seen by several runs */
  const starts: number[] = [];
  for (let s = 0; s + LEN < n; s += o.fast ? 4 : 2) starts.push(s);
  starts.push(Math.max(0, n - LEN));

  // reading goes on in the background, one picture at a time, a bit ahead of the network
  let reading: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(job: () => Promise<T>): Promise<T> => {
    const p = reading.then(job);
    reading = p.catch(() => undefined);
    return p;
  };
  const pics = new Map<number, Promise<Uint8Array>>();
  const backgrounds = new Map<number, Promise<Uint8Array>>();
  const background = (seg: number) =>
    inOrder(async () => {
      const a = frames[seg * SEGMENT];
      const b = frames[Math.min(n, (seg + 1) * SEGMENT) - 1];
      const extra = Math.max(0, (BG_MIN_S * fps - (b - a)) / 2);
      const from = Math.max(0, a - extra);
      const to = Math.min(Math.floor(duration * fps) - 1, b + extra);
      const samples: Uint8Array[] = [];
      for (let i = 0; i < BG_PICS; i++) samples.push(await grab(Math.round(from + ((to - from) * i) / (BG_PICS - 1))));
      return median(samples);
    });
  let asked = 0;
  const readUpTo = (end: number) => {
    for (; asked < Math.min(end, n); asked++) {
      const i = asked;
      if (i % SEGMENT === 0) backgrounds.set(i / SEGMENT, background(i / SEGMENT));
      pics.set(
        i,
        inOrder(() => grab(frames[i])),
      );
    }
  };

  // heat maps of the (at most LEN) pictures that later runs still add to; picture i uses slot i % LEN
  const heat = Array.from({ length: LEN }, () => new Float32Array(PLANE));
  const weight = new Float32Array(LEN);
  const spots: Spot[][] = [];
  const ours = overCourt(court, videoWidth, videoHeight);
  const finishUpTo = (end: number) => {
    for (let i = spots.length; i < end; i++) {
      const h = heat[i % LEN];
      const w = weight[i % LEN];
      for (let p = 0; p < PLANE; p++) h[p] /= w;
      spots.push(heatSpots(h, W, H, videoWidth / W, videoHeight / H).filter((p) => ours(frames[i], p)));
      h.fill(0);
      weight[i % LEN] = 0;
    }
  };

  let error: Error | null = null;
  let t0 = 0;
  let reported = 0;
  // the next runs are prepared while the device is still busy; each has its own input until it is done
  const inputs = Array.from({ length: net.lanes + 1 }, () => new Uint8Array(CHANNELS * PLANE));
  const running: Promise<Float32Array>[] = [];
  const launch = async (k: number) => {
    const s = starts[k];
    const input = inputs[k % inputs.length];
    readUpTo(s + LEN + AHEAD);
    input.set(await abortable(backgrounds.get(Math.floor(s / SEGMENT))!, signal), 0);
    for (let j = 0; j < LEN; j++) input.set(await abortable(pics.get(Math.min(s + j, n - 1))!, signal), (j + 1) * PIC);
    t0 ||= performance.now();
    return net.run(input, 255, signal);
  };
  let launched = 0;
  try {
    for (const [k, s] of starts.entries()) {
      for (; launched < Math.min(starts.length, k + inputs.length); launched++) {
        const run = modelRun(launch(launched), signal);
        run.catch(() => undefined); // reported when its turn comes
        running.push(run);
      }
      const out = await running.shift()!;
      for (let j = 0; j < LEN && s + j < n; j++) {
        // the middle pictures of a run are the most reliable
        const w = Math.min(j, LEN - 1 - j) + 1;
        const h = heat[(s + j) % LEN];
        for (let p = 0, q = j * PLANE; p < PLANE; p++, q++) h[p] += w * out[q];
        weight[(s + j) % LEN] += w;
      }
      const next = starts[k + 1] ?? n;
      finishUpTo(next);
      for (let i = s; i < next; i++) pics.delete(i);
      const now = performance.now();
      if (now - reported > 250) {
        reported = now;
        const eta = k ? ((now - t0) / (k + 1) / 1000) * (starts.length - k - 1) : NaN;
        onProgress({ f: frames[Math.min(n, s + LEN) - 1], done: k + 1, total: starts.length, eta, device });
      }
    }
  } catch (err) {
    if (!signal.aborted) {
      error = toError(err);
      model = null; // the next try may get another device
    }
  } finally {
    // nobody waits for the pictures that were still to be read when it stopped
    for (const p of [...pics.values(), ...backgrounds.values()]) p.catch(() => undefined);
    void reading.then(reader.close);
  }

  const done = spots.length;
  let last = performance.now();
  const path = await ownPath(spots, frames, fps, court, videoWidth, videoHeight, async (sorting) => {
    if (performance.now() - last < 30) return;
    onProgress({ f: o.endF, done: starts.length, total: starts.length, eta: 0, device, sorting });
    await breathe();
    last = performance.now();
  });
  return {
    keys: pathKeys(path, frames, fps, videoWidth, videoHeight),
    lastF: done === n ? o.endF : done ? frames[done - 1] : o.startF - 1,
    device,
    error,
  };
}
