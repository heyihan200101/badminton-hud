import type { Detection } from '../types';
import type { Tile } from './tiles';
import type { Picture } from '../video/reader';
import { cutByTile, mergeDetections, nms } from './boxes';
import { loadModel, type Compute, type Model } from './session';

export type YoloxId = 'yolox_s' | 'yolox_m' | 'yolox_l' | 'yolox_x';

const SIZE = 640;

/**
 * YOLOX (Megvii, Apache-2.0) ONNX models, 0.1.1rc0 exports: input 1x3x640x640 BGR 0-255,
 * image letterboxed at the top-left with grey 114; output 1x8400x85 (raw box offsets,
 * sigmoid objectness and class scores; class 0 = person).
 */
export class YoloxDetector {
  private model: Model;
  private grid: Float32Array;
  private stride: Float32Array;
  private canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D;

  private constructor(model: Model) {
    this.model = model;
    this.canvas.width = this.canvas.height = SIZE;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
    const g: number[] = [];
    const s: number[] = [];
    for (const st of [8, 16, 32]) {
      const n = SIZE / st;
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          g.push(x, y);
          s.push(st);
        }
    }
    this.grid = new Float32Array(g);
    this.stride = new Float32Array(s);
  }

  get backend() {
    return this.model.backend;
  }

  static async create(model: YoloxId, compute: Compute): Promise<YoloxDetector> {
    return new YoloxDetector(await loadModel(model, [1, 3, SIZE, SIZE], compute));
  }

  /** Person boxes (video px) in the tiles of a picture. The picture is only needed until this returns its promise. */
  async detect(picture: Picture, W: number, H: number, tiles: Tile[], minScore: number, signal: AbortSignal): Promise<Detection[]> {
    const inputs = tiles.map((t) => this.cut(picture, t));
    const found = await Promise.all(
      tiles.map(async (t, i) => this.people(await this.model.run(inputs[i], 1, signal), t, W, H, minScore)),
    );
    return mergeDetections(found.flat());
  }

  /** One tile as input for the model. */
  private cut(picture: Picture, t: Tile) {
    const r = Math.min(SIZE / t.w, SIZE / t.h);
    const dw = t.w * r;
    const dh = t.h * r;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = 'rgb(114,114,114)';
    ctx.fillRect(0, 0, SIZE, SIZE);
    if (t.flip) ctx.setTransform(-1, 0, 0, 1, dw, 0);
    ctx.drawImage(picture, t.x, t.y, t.w, t.h, 0, 0, dw, dh);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
    const plane = SIZE * SIZE;
    const inp = new Uint8Array(3 * plane);
    for (let i = 0, j = 0; i < plane; i++, j += 4) {
      inp[i] = px[j + 2]; // B
      inp[plane + i] = px[j + 1]; // G
      inp[2 * plane + i] = px[j]; // R
    }
    return inp;
  }

  private people(out: Float32Array, t: Tile, W: number, H: number, minScore: number): Detection[] {
    const r = Math.min(SIZE / t.w, SIZE / t.h);
    const n = out.length / 85;
    const dets: Detection[] = [];
    for (let i = 0; i < n; i++) {
      const o = i * 85;
      const score = out[o + 4] * out[o + 5];
      if (score < minScore) continue;
      const st = this.stride[i];
      const cx = (out[o] + this.grid[2 * i]) * st;
      const cy = (out[o + 1] + this.grid[2 * i + 1]) * st;
      const w = Math.exp(out[o + 2]) * st;
      const h = Math.exp(out[o + 3]) * st;
      let x = cx - w / 2;
      if (t.flip) x = t.w * r - (x + w);
      const box = { x: t.x + x / r, y: t.y + (cy - h / 2) / r, w: w / r, h: h / r };
      dets.push({ ...box, score, cut: cutByTile(box, t, W, H) });
    }
    return nms(dets, 0.5);
  }
}
