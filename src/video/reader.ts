import { abortable } from '../tracking/job';
import { frameTime, seekToFrame } from './frames';
import { readTrack, type VideoTrack } from './mp4';

export type Picture = VideoFrame | HTMLVideoElement;

/** The same video twice: an address that a page can play, and the file. */
export interface Source {
  src: string;
  file: Blob;
}

/** Reads pictures of a video, apart from the player on screen. */
export interface FrameReader {
  width: number;
  height: number;
  duration: number;
  /** The picture that a player shows at frame f. Good until the next call; one call at a time. */
  at(f: number): Promise<Picture>;
  /** Also possible while a picture is being read. */
  close(): void;
}

/** encoded pictures handed to the decoder in advance: it keeps going while a model is running */
const AHEAD = 16;
/** the file is read in pieces of this size */
const PIECE = 4 << 20;
/** the decoder is considered stuck when nothing comes out for this long */
const STUCK_MS = 5000;

/**
 * Decodes the pictures one after the other. Seeking in a <video> decodes everything since the last key picture again for
 * every single one, which are often 30 pictures or more.
 */
class Decoded {
  private file: Blob;
  private track: VideoTrack;
  /** picture numbers in the order in which they are shown */
  private shown: Uint32Array;
  private decoder: VideoDecoder;
  private out: VideoFrame[] = [];
  private failed: unknown = null;
  private wake = () => {};
  /** next picture for the decoder */
  private next = 0;
  /** time stamp of the picture asked for last; the ones before it are gone */
  private last = Infinity;
  private fed = 0;
  private came = 0;
  private flushed = false;
  private piece = new Uint8Array(0);
  private pieceAt = 0;

  constructor(file: Blob, track: VideoTrack) {
    this.file = file;
    this.track = track;
    this.shown = new Uint32Array(track.time.length).map((_, i) => i).sort((a, b) => track.time[a] - track.time[b]);
    this.decoder = new VideoDecoder({
      output: (frame) => {
        this.out.push(frame);
        this.came++;
        this.wake();
      },
      error: (err) => {
        this.failed = err;
        this.wake();
      },
    });
  }

  /** The picture on screen at a time: the last one that has started by then. */
  indexAt(t: number): number {
    const { time } = this.track;
    let a = 0;
    let b = this.shown.length;
    while (b - a > 1) {
      const m = (a + b) >> 1;
      if (time[this.shown[m]] <= t + 1e-6) a = m;
      else b = m;
    }
    return this.shown[a];
  }

  timeOf = (i: number) => this.track.time[i];
  private stamp = (i: number) => Math.round(this.track.time[i] * 1e6);

  /** The key picture from which picture i can be decoded. */
  private keyFor(i: number) {
    const { key, time } = this.track;
    let k = i;
    // pictures shown before their key picture also need the ones before that
    while (k > 0 && !(key[k] && time[k] <= time[i])) k--;
    return k;
  }

  private restart(k: number) {
    this.drop();
    this.decoder.reset();
    this.decoder.configure(this.track.config);
    this.next = k;
    this.fed = this.came = 0;
    this.flushed = false;
  }

  private drop() {
    for (const f of this.out.splice(0)) f.close();
  }

  private async feed() {
    const { offset, size, key } = this.track;
    const i = this.next++;
    const from = offset[i];
    if (from < this.pieceAt || from + size[i] > this.pieceAt + this.piece.length) {
      this.piece = new Uint8Array(await this.file.slice(from, from + Math.max(PIECE, size[i])).arrayBuffer());
      this.pieceAt = from;
    }
    const data = this.piece.subarray(from - this.pieceAt, from - this.pieceAt + size[i]);
    this.decoder.decode(new EncodedVideoChunk({ type: key[i] ? 'key' : 'delta', timestamp: this.stamp(i), data }));
    this.fed++;
  }

  async picture(i: number): Promise<VideoFrame> {
    const want = this.stamp(i);
    const k = this.keyFor(i);
    // go back, or skip pictures that nobody needs
    if (want < this.last || k > this.next) this.restart(k);
    this.last = want;
    for (;;) {
      if (this.failed) throw this.failed;
      while (this.out.length && this.out[0].timestamp < want) this.out.shift()!.close();
      if (this.out.length) {
        if (this.out[0].timestamp === want) return this.out[0];
        throw new Error(`picture ${i} is missing`);
      }
      if (this.next < this.track.size.length) {
        if (this.fed - this.came < AHEAD) {
          await this.feed();
          continue;
        }
      } else if (!this.flushed) {
        this.flushed = true;
        this.decoder.flush().catch(() => undefined);
      }
      await this.somethingNew();
    }
  }

  private somethingNew() {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the decoder is stuck')), STUCK_MS);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = () => {};
        resolve();
      };
    });
  }

  close() {
    this.drop();
    if (this.decoder.state !== 'closed') this.decoder.close();
  }
}

async function openPlayer(src: string, signal: AbortSignal) {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  const close = () => {
    video.removeAttribute('src');
    video.load();
  };
  const loaded = new Promise<void>((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error(video.error?.message || 'video error'));
  });
  video.src = src;
  try {
    await abortable(loaded, signal);
  } catch (err) {
    close();
    throw err;
  }
  return { video, close };
}

/** The time stamp of the picture that the player shows after a seek. */
async function shownAfterSeek(video: HTMLVideoElement, f: number, fps: number): Promise<number> {
  const shown = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no time stamp')), 3000);
    video.requestVideoFrameCallback((_now, meta) => {
      clearTimeout(timer);
      resolve(meta.mediaTime);
    });
  });
  const [time] = await Promise.all([shown, seekToFrame(video, f, fps)]);
  return time;
}

/** Decode the file directly, if the browser can and gets the same pictures as the player. */
async function openDecoded(file: Blob, video: HTMLVideoElement, fps: number): Promise<Decoded> {
  if (!('VideoDecoder' in window)) throw new Error('no VideoDecoder');
  const track = await readTrack(file);
  if (!(await VideoDecoder.isConfigSupported(track.config)).supported) throw new Error(`can't decode ${track.config.codec}`);
  const d = new Decoded(file, track);
  try {
    const f = Math.max(1, Math.floor((video.duration * fps) / 2));
    const i = d.indexAt(frameTime(f, fps, video.duration));
    const [shown, picture] = await Promise.all([shownAfterSeek(video, f, fps), d.picture(i)]);
    if (Math.abs(shown - d.timeOf(i)) > 0.001) throw new Error(`time ${d.timeOf(i)} instead of ${shown}`);
    if (picture.displayWidth !== video.videoWidth || picture.displayHeight !== video.videoHeight) throw new Error('other size');
    return d;
  } catch (err) {
    d.close();
    throw err;
  }
}

/** Open a video for reading. */
export async function openReader({ src, file }: Source, fps: number, signal: AbortSignal): Promise<FrameReader> {
  let player: Awaited<ReturnType<typeof openPlayer>> | null = await openPlayer(src, signal);
  const { videoWidth: width, videoHeight: height, duration } = player.video;
  let decoded: Decoded | null = null;
  const opening = openDecoded(file, player.video, fps);
  try {
    decoded = await abortable(opening, signal);
    player.close();
    player = null;
  } catch (err) {
    if (signal.aborted) {
      void opening.then((d) => d.close(), () => undefined).then(player?.close);
      throw err;
    }
    console.info('Reading the video by seeking:', err);
  }
  const read = async (f: number): Promise<Picture> => {
    if (decoded) {
      try {
        return await decoded.picture(decoded.indexAt(frameTime(f, fps, duration)));
      } catch (err) {
        console.warn('The decoder failed, going on by seeking', err);
        decoded.close();
        decoded = null;
      }
    }
    player ??= await openPlayer(src, signal);
    await seekToFrame(player.video, f, fps);
    return player.video;
  };
  let last: Promise<unknown> = Promise.resolve();
  const close = () => {
    // only after the last picture: a seek that never ends would look like a stuck decoder
    void last.then(() => {
      decoded?.close();
      player?.close();
    });
  };
  return {
    width,
    height,
    duration,
    at: (f) => {
      signal.throwIfAborted();
      const p = read(f);
      last = p.catch(() => undefined);
      return abortable(p, signal);
    },
    close,
  };
}
