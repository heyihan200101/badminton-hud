import { abortable } from '../tracking/job';
import { openReader, type Picture, type Source } from '../video/reader';
import { readSound } from '../video/mp4';
import { Mp4Writer, avc1, mp4a } from './mp4';
import { t } from '../i18n';

export interface ExportOptions {
  source: Source;
  width: number;
  height: number;
  fps: number;
  startF: number;
  endF: number;
  audio: boolean;
  bitrate: number;
  /** draws the finished picture (video + HUD) of frame f */
  draw: (ctx: CanvasRenderingContext2D, picture: Picture, f: number) => void;
  onProgress: (frac: number) => void;
  /** stops early; what is done by then is kept */
  signal: AbortSignal;
}

/** pictures that may wait for the encoder */
const WAITING = 8;
/** a player can start at a picture every so many seconds: jumping stays quick */
const KEY_SECONDS = 2;
/**
 * The first picture goes to the encoder this many times before it counts. Encoders begin with very little data per
 * picture, which would make the first quarter of a second blurred.
 */
const WARM_UP = 15;
const AAC = 'mp4a.40.2';
const AAC_RATE = 48000;
const AAC_BITRATE = 192000;

/** H.264 allows only even sizes. */
const even = (n: number) => n & ~1;

/**
 * Settings that this PC can encode, the best ones first: the graphics card, then the processor; each with the lowest
 * level that is enough, for old phones.
 */
async function pickEncoders(width: number, height: number, fps: number, bitrate: number): Promise<VideoEncoderConfig[]> {
  if (!('VideoEncoder' in window)) return [];
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  // level, largest picture and most work per second, in blocks of 16 x 16
  const levels = [
    [0x28, 8192, 245760],
    [0x2a, 8704, 522240],
    [0x32, 22080, 589824],
    [0x33, 36864, 983040],
    [0x34, 36864, 2073600],
  ].filter(([, size, work]) => blocks <= size && blocks * fps <= work);
  const found: VideoEncoderConfig[] = [];
  for (const hardwareAcceleration of ['prefer-hardware', 'prefer-software', 'no-preference'] as const)
    search: for (const profile of ['6400', '4d00', '42e0'])
      for (const [level] of levels) {
        const config: VideoEncoderConfig = {
          codec: `avc1.${profile}${level.toString(16)}`,
          width,
          height,
          bitrate,
          framerate: fps,
          hardwareAcceleration,
          avc: { format: 'avc' },
        };
        if ((await VideoEncoder.isConfigSupported(config).catch(() => null))?.supported) {
          found.push(config);
          break search;
        }
      }
  return found;
}

/** Can this browser write MP4 files? */
export const canMp4 = () => pickEncoders(1920, 1080, 30, 8e6).then((all) => all.length > 0);

type Bytes = Uint8Array<ArrayBuffer>;

function bytesOf(chunk: EncodedVideoChunk | EncodedAudioChunk): Bytes {
  const b = new Uint8Array(chunk.byteLength);
  chunk.copyTo(b);
  return b;
}

const copyOf = (b: AllowSharedBufferSource): Bytes =>
  ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice() : new Uint8Array(b).slice();

/** The sound of the exported part, ready to be written. */
interface Sound {
  entry: Bytes;
  scale: number;
  skip: number;
  ticks: ArrayLike<number>;
  sample: (i: number) => Bytes;
}

/** Takes the sound as it is, without encoding it again. */
async function copySound(file: Blob, from: number, to: number): Promise<Sound | null> {
  const s = await readSound(file);
  if (!s) return null;
  const n = s.time.length;
  let a = 0;
  while (a < n && s.time[a] + s.ticks[a] / s.scale <= from) a++;
  let b = a;
  while (b < n && s.time[b] < to) b++;
  if (a === b) return null;
  // each bit of AAC is mixed with the one before it
  if (a > 0) a--;
  // the sound lies between the pictures: read it piece by piece
  const parts: Bytes[] = [];
  for (let i = a; i < b; ) {
    let j = i + 1;
    while (j < b && s.offset[j] === s.offset[j - 1] + s.size[j - 1]) j++;
    const piece = new Uint8Array(await file.slice(s.offset[i], s.offset[j - 1] + s.size[j - 1]).arrayBuffer());
    for (let k = i, p = 0; k < j; p += s.size[k++]) parts.push(piece.subarray(p, p + s.size[k]));
    i = j;
  }
  return { entry: s.entry, scale: s.scale, skip: Math.round((from - s.time[a]) * s.scale), ticks: s.ticks.subarray(a, b), sample: (i) => parts[i] };
}

/** Sound in any other form: decode it all, encode the part as AAC. */
async function encodeSound(file: Blob, from: number, to: number): Promise<Sound | null> {
  const all = await new OfflineAudioContext(2, 1, AAC_RATE).decodeAudioData(await file.arrayBuffer());
  const a = Math.round(from * AAC_RATE);
  const n = Math.min(Math.round(to * AAC_RATE), all.length) - a;
  if (n <= 0) return null;
  const config = { codec: AAC, sampleRate: AAC_RATE, numberOfChannels: 2, bitrate: AAC_BITRATE };
  const parts: Bytes[] = [];
  const ticks: number[] = [];
  let entry: Bytes | null = null;
  let failed: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const c = meta?.decoderConfig;
      if (c?.description) entry ??= mp4a(c.numberOfChannels, c.sampleRate, AAC_BITRATE, copyOf(c.description));
      parts.push(bytesOf(chunk));
      ticks.push(1024);
    },
    error: (err) => (failed = err),
  });
  encoder.configure(config);
  const left = all.getChannelData(0);
  const right = all.numberOfChannels > 1 ? all.getChannelData(1) : left;
  for (let p = 0; p < n; p += AAC_RATE) {
    const k = Math.min(AAC_RATE, n - p);
    const data = new Float32Array(2 * k);
    data.set(left.subarray(a + p, a + p + k));
    data.set(right.subarray(a + p, a + p + k), k);
    const bit = new AudioData({ format: 'f32-planar', sampleRate: AAC_RATE, numberOfFrames: k, numberOfChannels: 2, timestamp: (p / AAC_RATE) * 1e6, data });
    encoder.encode(bit);
    bit.close();
  }
  await encoder.flush();
  encoder.close();
  if (failed) throw failed;
  return entry && { entry, scale: AAC_RATE, skip: 0, ticks, sample: (i) => parts[i] };
}

async function soundOf(file: Blob, from: number, to: number): Promise<Sound | null> {
  try {
    return await copySound(file, from, to);
  } catch (err) {
    console.info('Encoding the sound again:', err);
  }
  try {
    return await encodeSound(file, from, to);
  } catch (err) {
    console.warn('No sound:', err);
    throw new Error(t('err.sound'));
  }
}

/**
 * Writes the range as an MP4 without playing it: decode a picture, draw the HUD, encode it, one after the other and as
 * fast as the PC can. No picture gets lost, however slow it is, and the window may be hidden.
 */
export async function exportMp4(o: ExportOptions): Promise<Blob> {
  const configs = await pickEncoders(even(o.width), even(o.height), o.fps, o.bitrate);
  if (!configs.length) throw new Error(t('err.noRecord', { f: 'MP4' }));
  for (;;) {
    const config = configs.shift()!;
    try {
      return await write(o, config);
    } catch (err) {
      // a graphics driver may promise more than it can do
      if (!(err instanceof EncoderError) || !configs.length) throw err;
      console.warn(`The encoder failed (${config.hardwareAcceleration}), trying another one`, err);
    }
  }
}

class EncoderError extends Error {}

async function write(o: ExportOptions, config: VideoEncoderConfig): Promise<Blob> {
  const { fps, startF, endF, signal } = o;
  const { width, height } = config;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const reader = await openReader(o.source, fps, signal);
  const writer = new Mp4Writer();
  // a frame rate like 29.97 comes out exactly
  const scale = Math.round(fps * 1000);
  const stamp = (k: number) => Math.round(((k + WARM_UP) * 1e6) / fps);
  let track = -1;
  let written = 0;
  let sound: Sound | null = null;
  let soundTrack = -1;
  let soundDone = 0;
  let soundTicks = 0;
  let failed: EncoderError | null = null;
  let wake = () => {};
  const fail = (err: unknown) => (failed ??= new EncoderError(err instanceof Error ? err.message : String(err)));

  /** Sound up to this many seconds, so that a player finds it next to the pictures. */
  const writeSound = (until: number) => {
    if (!sound) return;
    if (soundTrack < 0) soundTrack = writer.track({ kind: 'soun', entry: sound.entry, scale: sound.scale, skip: sound.skip });
    while (soundDone < sound.ticks.length && soundTicks - sound.skip < until * sound.scale) {
      writer.add(soundTrack, sound.sample(soundDone), sound.ticks[soundDone]);
      soundTicks += sound.ticks[soundDone++];
    }
  };

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        const c = meta?.decoderConfig;
        if (track < 0) {
          if (!c?.description) throw new Error('no description of the pictures');
          track = writer.track({ kind: 'vide', entry: avc1(width, height, copyOf(c.description), c.colorSpace), scale, skip: 0, width, height });
        }
        if (chunk.timestamp < stamp(0)) return;
        if (chunk.timestamp !== stamp(written)) throw new Error('pictures out of order');
        writer.add(track, bytesOf(chunk), 1000, chunk.type === 'key');
        if (++written % Math.round(fps) === 0) writeSound(written / fps);
      } catch (err) {
        fail(err);
      }
      wake();
    },
    error: (err) => {
      fail(err);
      wake();
    },
  });

  let k = -WARM_UP;
  try {
    if (o.audio) sound = await abortable(soundOf(o.source.file, startF / fps, (endF + 1) / fps), signal);
    try {
      encoder.configure(config);
    } catch (err) {
      throw fail(err);
    }
    const total = endF - startF + 1;
    const keyEvery = Math.max(1, Math.round(fps * KEY_SECONDS));
    let told = 0;
    for (; k < total; k++) {
      if (k >= 0 || k === -WARM_UP) {
        const f = startF + Math.max(0, k);
        o.draw(ctx, await reader.at(f), f);
      }
      if (failed) throw failed;
      const frame = new VideoFrame(canvas, { timestamp: stamp(k), duration: Math.round(1e6 / fps) });
      try {
        encoder.encode(frame, { keyFrame: k >= 0 && k % keyEvery === 0 });
      } catch (err) {
        throw fail(err);
      } finally {
        frame.close();
      }
      while (encoder.encodeQueueSize > WAITING && !failed)
        await new Promise<void>((resolve) => {
          wake = resolve;
          encoder.addEventListener('dequeue', () => resolve(), { once: true });
        });
      const now = performance.now();
      if (now - told > 100) {
        told = now;
        o.onProgress(Math.max(0, k / total));
      }
    }
  } catch (err) {
    // stopped by hand: keep what there is
    if (!signal.aborted || k <= 0) {
      if (encoder.state !== 'closed') encoder.close();
      throw err;
    }
  } finally {
    reader.close();
  }
  await encoder.flush().catch(fail);
  if (encoder.state !== 'closed') encoder.close();
  if (failed) throw failed;
  if (written !== k) throw new EncoderError(`${written} pictures instead of ${k}`);
  writeSound(written / fps);
  o.onProgress(1);
  return writer.finish();
}
