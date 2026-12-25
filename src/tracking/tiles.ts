export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile extends Rect {
  /** run on the horizontally mirrored image (test-time augmentation) */
  flip?: boolean;
}

/**
 * Detection passes over the court region:
 *  roi   – the whole region in one pass
 *  split – 1-3 overlapping columns (close to square, so small players get more model pixels)
 *  grid  – two rows of smaller tiles (far players get ~2x more pixels)
 *  flip  – mirrored "split" passes
 */
export type Pass = 'roi' | 'split' | 'grid' | 'flip';

function columns(roi: Rect, n: number, y: number, h: number, flip: boolean): Tile[] {
  const ov = 0.22;
  const tw = roi.w / (n - (n - 1) * ov);
  return Array.from({ length: n }, (_, i) => ({ x: roi.x + i * tw * (1 - ov), y, w: tw, h, flip }));
}

export function makeTiles(roi: Rect, passes: Pass[]): Tile[] {
  const tiles: Tile[] = [];
  if (passes.includes('roi')) tiles.push({ ...roi });
  const aspect = roi.w / roi.h;
  const n = aspect > 2.4 ? 3 : aspect > 1.3 ? 2 : 1;
  if (passes.includes('split')) tiles.push(...columns(roi, n, roi.y, roi.h, false));
  if (passes.includes('flip')) tiles.push(...columns(roi, n, roi.y, roi.h, true));
  if (passes.includes('grid')) {
    const rh = roi.h * 0.6; // two rows, 20% overlap
    const m = Math.max(2, Math.round(roi.w / (rh * 1.25)));
    for (const y of [roi.y, roi.y + roi.h - rh]) tiles.push(...columns(roi, m, y, rh, false));
  }
  return tiles;
}
