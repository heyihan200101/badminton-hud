import * as ort from 'onnxruntime-web/webgpu';
import { MissingFileError } from './errors';
import { t, type TKey } from '../i18n';

const BASE = import.meta.env.BASE_URL;
const RUNTIME = `${BASE}ort/ort-wasm-simd-threaded.asyncify`;
// The runtime is served from public/ort. In the built page its JS part has to come from there too: its threads load
// the file they were started from, which would otherwise be the whole editor, and they would never get ready.
// The dev server refuses to import a public/ .mjs, but there the copy inside onnxruntime-web is a file of its own.
ort.env.wasm.wasmPaths = import.meta.env.PROD
  ? { wasm: `${RUNTIME}.wasm`, mjs: new URL(`${RUNTIME}.mjs`, location.href).href }
  : { wasm: `${RUNTIME}.wasm` };
// multi-threaded WASM needs cross-origin isolation (COOP/COEP headers set in vite.config.ts)
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
// laptops with two graphics chips: use the fast one
ort.env.webgpu.powerPreference = 'high-performance';

export type Backend = 'npu' | 'webgpu' | 'wasm';
/** what a model should run on; if that doesn't work the next one is used */
export type Compute = 'npu' | 'gpu' | 'cpu';

export const backendName = (b: Backend) =>
  b === 'npu' ? 'NPU' : b === 'webgpu' ? 'WebGPU' : `WASM${self.crossOriginIsolated ? ' (multi-thread)' : ''}`;

/** A model with one input and one output. */
export interface Model {
  backend: Backend;
  /** how many runs the device takes at once: with more than one the next is ready when it has finished the one before */
  lanes: number;
  /** Runs it on input / scale. Further runs wait for their turn; the input may be changed again when it is done. */
  run(input: Uint8Array<ArrayBuffer>, scale: number, signal: AbortSignal): Promise<Float32Array>;
}

/** Hand over at most `lanes` runs at a time, in the order in which they come. */
function inLanes(backend: Backend, lanes: number, run: (input: Uint8Array<ArrayBuffer>, scale: number) => Promise<Float32Array>): Model {
  let free = lanes;
  const waiting: (() => void)[] = [];
  return {
    backend,
    lanes,
    run: async (input, scale, signal) => {
      if (free > 0) free--;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        signal.throwIfAborted();
        return await run(input, scale);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    },
  };
}

/** one run on the NPU, one waiting right behind it, one on its way there or back (see SLOTS in desktop/Npu.cs) */
const NPU_LANES = 3;

let npu: Promise<string | null> | null = null;
let npuFailed = false;

/** Name of the NPU, or null. Only the desktop program (folder desktop/) can use it, a browser can't. */
export function npuDevice(): Promise<string | null> {
  npu ??= fetch(`${BASE}npu/info`)
    // the dev server answers unknown addresses with index.html
    .then((r) => (r.ok && r.headers.get('content-type')?.includes('json') ? (r.json() as Promise<{ device: string | null }>) : null))
    .then((i) => i?.device ?? null)
    .catch(() => null);
  return npu.then((d) => (npuFailed ? null : d));
}

async function post(url: string, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
  const res = await fetch(BASE + url, { method: 'POST', body });
  if (!res.ok) throw new Error(`NPU: ${await res.text()}`);
  return res;
}

/** The desktop program's side of the window (WebView2). */
interface Host {
  addEventListener(type: 'sharedbufferreceived', on: (e: SharedMemory) => void): void;
  removeEventListener(type: 'sharedbufferreceived', on: (e: SharedMemory) => void): void;
}
interface SharedMemory {
  additionalData: { memory: number };
  getBuffer(): ArrayBuffer;
}

interface NpuInfo {
  /** bytes that the model takes, 32-bit floats that it gives */
  inputs: number;
  outputs: number;
  /** number of the memory shared with the program, 0 = none */
  memory: number;
  /** size of one of its NPU_LANES parts: first the output, then the input */
  part: number;
}

async function loadOnNpu(model: string): Promise<Model> {
  const host = (window as { chrome?: { webview?: Host } }).chrome?.webview;
  const got = new Map<number, ArrayBuffer>();
  let arrived = () => {};
  const onMemory = (e: SharedMemory) => {
    got.set(e.additionalData.memory, e.getBuffer());
    arrived();
  };
  host?.addEventListener('sharedbufferreceived', onMemory);
  const { inputs, outputs, memory, part } = (await (await post(`npu/load?model=${model}`)).json()) as NpuInfo;
  while (memory && !got.has(memory)) await new Promise<void>((resolve) => (arrived = resolve));
  host?.removeEventListener('sharedbufferreceived', onMemory);
  const shared = got.get(memory);
  const parts = Array.from({ length: NPU_LANES }, (_, i) => i);
  const run = async (input: Uint8Array<ArrayBuffer>, scale: number) => {
    const url = `npu/run?model=${model}&scale=${scale}`;
    // the NPU's TrackNet file has no empty channel at the end (see shuttle.ts)
    const bytes = input.subarray(0, inputs);
    // sending the numbers takes longer than the NPU: only without the program's own window
    if (!shared) return new Float32Array(await (await post(url, bytes)).arrayBuffer());
    const i = parts.pop()!;
    try {
      new Uint8Array(shared, i * part + 4 * outputs, inputs).set(bytes);
      await post(`${url}&memory=${memory}&part=${i}`);
      return new Float32Array(shared, i * part, outputs).slice();
    } finally {
      parts.push(i);
    }
  };
  return inLanes('npu', NPU_LANES, (input, scale) =>
    run(input, scale).catch((err) => {
      npuFailed = true;
      throw err;
    }),
  );
}

interface Extra {
  /** error text when the file is not there */
  missing?: TKey;
  options?: ort.InferenceSession.SessionOptions;
}

/** Load public/models/{model}.onnx for inputs of the given shape. */
export async function loadModel(
  model: string,
  shape: number[],
  compute: Compute,
  { missing = 'err.noModel', options }: Extra = {},
): Promise<Model> {
  if (compute === 'npu' && (await npuDevice())) {
    try {
      return await loadOnNpu(model);
    } catch (err) {
      console.warn('NPU not usable, trying the GPU', err);
    }
  }
  const url = `${BASE}models/${model}.onnx`;
  // the dev server answers missing files with index.html: catch that with a clear message
  const probe = await fetch(url, { method: 'HEAD' });
  if (!probe.ok || (probe.headers.get('content-type') ?? '').includes('html')) throw new MissingFileError(t(missing, { model }));
  const create = async (backend: 'webgpu' | 'wasm'): Promise<Model> => {
    const session = await ort.InferenceSession.create(url, { graphOptimizationLevel: 'all', ...options, executionProviders: [backend] });
    const floats = new Float32Array(shape.reduce((a, b) => a * b, 1));
    return inLanes(backend, 1, async (input, scale) => {
      for (let i = 0; i < floats.length; i++) floats[i] = input[i] / scale;
      const res = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', floats, shape) });
      return res[session.outputNames[0]].data as Float32Array;
    });
  };
  if (compute !== 'cpu' && 'gpu' in navigator) {
    try {
      return await create('webgpu');
    } catch (err) {
      console.warn('WebGPU not usable, falling back to WASM', err);
    }
  }
  return create('wasm');
}
