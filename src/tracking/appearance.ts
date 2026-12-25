/**
 * Clothing colours of a person: normalised H(16) x S(4) x V(4) histograms of the shirt and the shorts.
 * The tracker tells people apart by them. Two players in the same shirt usually still differ in the shorts.
 */
export type Hist = Float32Array;

export interface Look {
  shirt?: Hist;
  shorts?: Hist;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const BINS = 16 * 4 * 4;

/** Colours of the person in `box`; `legs` = false when the lower part of the body can't be seen. */
export const lookOf = (img: ImageData, scale: number, box: Box, legs: boolean): Look => ({
  shirt: colours(img, scale, box, 0.15, 0.55),
  shorts: legs ? colours(img, scale, box, 0.52, 0.72) : undefined,
});

/** Histogram of the middle of the box between two heights (0 = top, 1 = bottom). */
function colours(img: ImageData, scale: number, box: Box, top: number, bottom: number): Hist | undefined {
  const x0 = Math.max(0, Math.floor((box.x + 0.25 * box.w) * scale));
  const x1 = Math.min(img.width, Math.ceil((box.x + 0.75 * box.w) * scale));
  const y0 = Math.max(0, Math.floor((box.y + top * box.h) * scale));
  const y1 = Math.min(img.height, Math.ceil((box.y + bottom * box.h) * scale));
  if (x1 - x0 < 3 || y1 - y0 < 3) return undefined;
  const h = new Float32Array(BINS);
  const d = img.data;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4;
      const r = d[i] / 255;
      const g = d[i + 1] / 255;
      const b = d[i + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const c = max - min;
      let hue = 0;
      if (c > 0) {
        if (max === r) hue = ((g - b) / c + 6) % 6;
        else if (max === g) hue = (b - r) / c + 2;
        else hue = (r - g) / c + 4;
      }
      const s = max ? c / max : 0;
      const hb = Math.min(15, Math.floor((hue / 6) * 16));
      const sb = Math.min(3, Math.floor(s * 4));
      const vb = Math.min(3, Math.floor(max * 4));
      h[hb * 16 + sb * 4 + vb]++;
      n++;
    }
  }
  for (let k = 0; k < BINS; k++) h[k] /= n;
  return h;
}

/** Bhattacharyya coefficient: 1 = identical colours, 0 = nothing in common. */
function similarity(a: Hist, b: Hist): number {
  let s = 0;
  for (let k = 0; k < a.length; k++) s += Math.sqrt(a[k] * b[k]);
  return s;
}

/**
 * How alike two people are dressed, 0..1: the same player usually scores above 0.75, different ones
 * around 0.5. undefined when nothing can be compared.
 */
export function likeness(a: Look, b: Look): number | undefined {
  const shirt = a.shirt && b.shirt && similarity(a.shirt, b.shirt);
  const shorts = a.shorts && b.shorts && similarity(a.shorts, b.shorts);
  if (shirt === undefined) return shorts;
  return shorts === undefined ? shirt : (shirt + shorts) / 2;
}

const mix = (a: Hist | undefined, b: Hist | undefined, k: number): Hist | undefined =>
  a && b ? a.map((v, i) => v * (1 - k) + b[i] * k) : (a ?? b);

/** Learn a little (share k) from a new view of the same person. */
export const blend = (a: Look, b: Look, k: number): Look => ({ shirt: mix(a.shirt, b.shirt, k), shorts: mix(a.shorts, b.shorts, k) });
