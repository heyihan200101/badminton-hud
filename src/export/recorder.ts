import { seekToFrame } from '../video/frames';
import { t } from '../i18n';

interface Options {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  fps: number;
  startF: number;
  endF: number;
  audio: boolean;
  bitrate: number;
  onProgress: (frac: number) => void;
  signal: { cancelled: boolean };
}

let audioRoute: { ctx: AudioContext; dest: MediaStreamAudioDestinationNode; video: HTMLVideoElement } | null = null;

/** Route the video's audio through WebAudio once, so it can be recorded and still heard. */
function audioStream(video: HTMLVideoElement): MediaStream | null {
  try {
    if (!audioRoute || audioRoute.video !== video) {
      const ctx = new AudioContext();
      const src = ctx.createMediaElementSource(video);
      const dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      src.connect(ctx.destination);
      audioRoute = { ctx, dest, video };
    }
    void audioRoute.ctx.resume();
    return audioRoute.dest.stream;
  } catch {
    return null;
  }
}

const MIME_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

/** Best recording type of this browser, or ''. */
export const pickMime = () => MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';

/**
 * WebM in real time: plays the range while the app keeps redrawing the canvas (video + HUD)
 * every frame; canvas.captureStream + MediaRecorder record it. MP4 files are written by video.ts, without playing.
 */
export async function recordWebm(o: Options): Promise<Blob> {
  const { video, canvas } = o;
  const mimeType = pickMime();
  if (!mimeType) throw new Error(t('err.noRecord', { f: 'WebM' }));
  video.pause();
  await seekToFrame(video, o.startF, o.fps);

  const stream = canvas.captureStream(o.fps);
  if (o.audio) {
    const a = audioStream(video);
    a?.getAudioTracks().forEach((t) => stream.addTrack(t));
  }
  const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: o.bitrate });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));

  const endT = (o.endF + 1) / o.fps;
  const startT = o.startF / o.fps;
  rec.start(250);
  const prevMuted = video.muted;
  video.muted = !o.audio && prevMuted;
  await video.play();

  await new Promise<void>((resolve) => {
    const tick = () => {
      const t = video.currentTime;
      o.onProgress(Math.min(1, (t - startT) / (endT - startT)));
      if (o.signal.cancelled || t >= endT || video.ended) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
  video.pause();
  video.muted = prevMuted;
  // let the last frames flush
  await new Promise((r) => setTimeout(r, 300));
  rec.stop();
  await stopped;
  stream.getVideoTracks().forEach((t) => t.stop());
  return new Blob(chunks, { type: mimeType.split(';')[0] });
}
