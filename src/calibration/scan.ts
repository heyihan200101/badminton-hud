import type { CameraView, Project } from '../types';
import { openReader, type Source } from '../video/reader';
import { SCAN_W, findViews, type Gray } from './align';
import type { Calib } from './calib';

/** Look through a video for camera moves. The player on screen stays free for editing. */
export async function scanCamera(
  source: Source,
  calib: Calib,
  { fps, calibF }: Pick<Project, 'fps' | 'calibF'>,
  n: number,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<CameraView[]> {
  const reader = await openReader(source, fps, signal);
  try {
    const { width, height } = reader;
    const w = SCAN_W;
    const h = Math.round((w * height) / width);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.imageSmoothingQuality = 'high';
    const get = async (f: number): Promise<Gray> => {
      ctx.drawImage(await reader.at(f), 0, 0, w, h);
      const px = ctx.getImageData(0, 0, w, h).data;
      const d = new Uint8Array(w * h);
      for (let i = 0, j = 0; i < d.length; i++, j += 4) d[i] = (77 * px[j] + 150 * px[j + 1] + 29 * px[j + 2]) >> 8;
      return { w, h, d };
    };
    return await findViews({ get, n, fps, ref: calibF, width, height, calib, onProgress, signal });
  } finally {
    reader.close();
  }
}

/** Time of a frame as m:ss */
export function clock(f: number, fps: number) {
  const s = Math.floor(f / fps);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
