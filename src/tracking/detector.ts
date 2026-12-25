import { FilesetResolver, ObjectDetector } from '@mediapipe/tasks-vision';
import type { Detection } from '../types';
import type { Picture } from '../video/reader';
import type { Tile } from './tiles';
import type { QualityPreset } from './presets';
import { YoloxDetector, type YoloxId } from './yolox';
import { cutByTile, mergeDetections } from './boxes';
import { MissingFileError } from './errors';
import { backendName, type Compute } from './session';
import { t } from '../i18n';

export type ModelId = 'lite0' | 'lite2';

const BASE = import.meta.env.BASE_URL;
const MODEL_URL: Record<ModelId, string> = {
  lite0: `${BASE}models/efficientdet_lite0.tflite`,
  lite2: `${BASE}models/efficientdet_lite2.tflite`,
};

export type DelegateId = 'CPU' | 'GPU';

/** how long the model may take to load before giving up on the GPU / entirely */
const GPU_TIMEOUT_MS = 20_000;
const CPU_TIMEOUT_MS = 60_000;

/** Reject if the detector is not ready in time; one that turns up late is released. */
function withTimeout(p: Promise<ObjectDetector>, ms: number): Promise<ObjectDetector> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error(t('err.modelTimeout')));
    }, ms);
    p.then(
      (d) => {
        clearTimeout(timer);
        if (late) d.close();
        else resolve(d);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const cache = new Map<string, Promise<ObjectDetector>>();
let delegateUsed: DelegateId | null = null;

export const detectorDelegate = () => delegateUsed;

async function create(model: ModelId, delegate: DelegateId): Promise<ObjectDetector> {
  // the dev server answers missing files with index.html: catch that with a clear message
  const probe = await fetch(`${BASE}mediapipe-wasm/vision_wasm_internal.js`, { method: 'HEAD' });
  if (!probe.ok || (probe.headers.get('content-type') ?? '').includes('html'))
    throw new MissingFileError(t('err.noRuntime'));
  const fileset = await FilesetResolver.forVisionTasks(`${BASE}mediapipe-wasm`);
  const opts = (delegate: 'GPU' | 'CPU') => ({
    baseOptions: { modelAssetPath: MODEL_URL[model], delegate },
    runningMode: 'IMAGE' as const,
    scoreThreshold: 0.2,
    maxResults: 25,
    categoryAllowlist: ['person'],
  });
  if (delegate === 'GPU') {
    try {
      const d = await withTimeout(ObjectDetector.createFromOptions(fileset, opts('GPU')), GPU_TIMEOUT_MS);
      delegateUsed = 'GPU';
      return d;
    } catch (err) {
      // no WebGL2, or the GPU never got ready: fall back to WASM
      console.warn('GPU detector unavailable, using the CPU', err);
    }
  }
  const d = await withTimeout(ObjectDetector.createFromOptions(fileset, opts('CPU')), CPU_TIMEOUT_MS);
  delegateUsed = 'CPU';
  return d;
}

export function getDetector(model: ModelId, delegate: DelegateId = 'CPU') {
  const key = `${model}:${delegate}`;
  let p = cache.get(key);
  if (!p) {
    p = create(model, delegate);
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

const tileCanvas = document.createElement('canvas');
const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: false })!;

/** MediaPipe: detect people in the given tiles of a picture; boxes are in video px. */
function detectMediaPipe(detector: ObjectDetector, picture: Picture, W: number, H: number, tiles: Tile[], minScore: number): Detection[] {
  const all: Detection[] = [];
  for (const t of tiles) {
    if (t.flip) continue;
    const w = Math.round(t.w);
    const h = Math.round(t.h);
    if (w < 8 || h < 8) continue;
    tileCanvas.width = w;
    tileCanvas.height = h;
    tileCtx.drawImage(picture, t.x, t.y, t.w, t.h, 0, 0, w, h);
    const res = detector.detect(tileCanvas);
    for (const det of res.detections) {
      const bb = det.boundingBox;
      const score = det.categories[0]?.score ?? 0;
      if (!bb || score < minScore) continue;
      const box = { x: bb.originX + t.x, y: bb.originY + t.y, w: bb.width, h: bb.height };
      all.push({ ...box, score, cut: cutByTile(box, t, W, H) });
    }
  }
  return mergeDetections(all);
}

export interface PersonDetector {
  label: string;
  backend: string;
  /** `picture` is W x H and only needed until this returns its promise: the next one can be read meanwhile. */
  detect(picture: Picture, W: number, H: number, tiles: Tile[], minScore: number, signal: AbortSignal): Promise<Detection[]>;
}

const yoloxCache = new Map<string, Promise<YoloxDetector>>();

/** Build the detector for a quality preset. MediaPipe can't use the NPU: it takes the GPU then. */
export async function createPersonDetector(preset: QualityPreset, compute: Compute): Promise<PersonDetector> {
  if (preset.engine === 'mediapipe') {
    const d = await getDetector('lite0', compute === 'cpu' ? 'CPU' : 'GPU');
    return {
      label: 'MediaPipe Lite0',
      backend: delegateUsed === 'GPU' ? 'WebGL' : 'WASM',
      detect: async (p, W, H, tiles, m) => detectMediaPipe(d, p, W, H, tiles, m),
    };
  }
  const model = preset.model as YoloxId;
  const key = `${model}:${compute}`;
  let p = yoloxCache.get(key);
  if (!p) {
    p = YoloxDetector.create(model, compute);
    p.catch(() => yoloxCache.delete(key));
    yoloxCache.set(key, p);
  }
  const y = await p;
  return {
    label: model.replace('yolox_', 'YOLOX-'),
    backend: backendName(y.backend),
    detect: (...picture) => y.detect(...picture),
  };
}
