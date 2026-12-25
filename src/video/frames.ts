import { t } from '../i18n';

/** Frame index for a media time. Robust to both frame-start times and mid-frame seek targets. */
export function frameOf(t: number, fps: number) {
  return Math.max(0, Math.round(t * fps - 0.25));
}

export function frameCount(duration: number, fps: number) {
  return Number.isFinite(duration) ? Math.max(1, Math.floor(duration * fps)) : 1;
}

/** a seek normally takes well under a second; after this long the decoder is considered stuck */
const SEEK_TIMEOUT_MS = 4000;
const latestSeek = new WeakMap<HTMLVideoElement, symbol>();
const recovering = new WeakSet<HTMLVideoElement>();

/** True while a stuck video is being reloaded (its load events are not a newly opened file). */
export const isRecovering = (video: HTMLVideoElement) => recovering.has(video);

/** Resolves true on the event, false after the timeout. */
function waitFor(video: HTMLVideoElement, event: string, ms = SEEK_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      video.removeEventListener(event, onEvent);
      resolve(ok);
    };
    const onEvent = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    video.addEventListener(event, onEvent);
  });
}

/** A time in the middle of frame f. */
export const frameTime = (f: number, fps: number, duration: number) => Math.min((f + 0.5) / fps, Math.max(0, duration - 0.001));

/**
 * Seek so that frame f is displayed; resolves once the frame is decoded.
 * Browsers occasionally never finish a seek (decoder hiccup): then the seek is retried,
 * next the video is reloaded, and only if that fails too the promise rejects.
 */
export async function seekToFrame(video: HTMLVideoElement, f: number, fps: number): Promise<void> {
  const target = frameTime(f, fps, video.duration);
  const me = Symbol();
  latestSeek.set(video, me);
  if (!video.seeking && Math.abs(video.currentTime - target) < 1e-4 && video.readyState >= 2) return;
  // a newer seek has taken over: leave the recovery to that one
  const outdated = () => latestSeek.get(video) !== me;
  const attempt = (time: number) => {
    const seeked = waitFor(video, 'seeked');
    video.currentTime = time;
    return seeked;
  };

  if ((await attempt(target)) || outdated()) return;
  console.warn(`Seek to frame ${f} got stuck, retrying`);
  if ((await attempt(Math.max(0, target - 0.002))) || outdated()) return;
  console.warn('Seek is still stuck, reloading the video');
  recovering.add(video);
  try {
    const loaded = waitFor(video, 'loadeddata', 2 * SEEK_TIMEOUT_MS);
    video.load();
    if ((await loaded) && (outdated() || (await attempt(target)))) return;
  } finally {
    recovering.delete(video);
  }
  throw new Error(t('err.seek'));
}

/**
 * Estimate the frame rate by briefly playing the (muted) video and measuring
 * the media-time step between consecutive presented frames.
 */
export async function probeFps(video: HTMLVideoElement): Promise<number | null> {
  if (!('requestVideoFrameCallback' in video)) return null;
  const wasMuted = video.muted;
  video.muted = true;
  // median step between consecutive media timestamps (robust to dropped frames and VFR gaps)
  const times: number[] = [];
  const result = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => finish(), 3000);
    const finish = () => {
      clearTimeout(timer);
      video.pause();
      const ts = [...new Set(times)].sort((x, y) => x - y).slice(2);
      if (ts.length < 6) return resolve(null);
      const steps: number[] = [];
      for (let i = 1; i < ts.length; i++) steps.push(ts[i] - ts[i - 1]);
      steps.sort((x, y) => x - y);
      const step = steps[Math.floor(steps.length / 2)];
      resolve(step > 0 ? 1 / step : null);
    };
    const cb = (_now: number, meta: VideoFrameCallbackMetadata) => {
      times.push(meta.mediaTime);
      if (times.length >= 45) finish();
      else video.requestVideoFrameCallback(cb);
    };
    video.requestVideoFrameCallback(cb);
    video.play().catch(() => finish());
  });
  video.muted = wasMuted;
  if (!result || !Number.isFinite(result)) return null;
  // snap to common rates when close
  for (const r of [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120]) if (Math.abs(result - r) < 0.1) return r;
  return Math.round(result * 100) / 100;
}
