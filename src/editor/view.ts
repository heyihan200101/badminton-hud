import type { Pt } from '../types';
import type { Pad } from './scene';

/** Editor zoom: magnification and the video position (px) shown at the top-left of the stage. */
export interface View {
  z: number;
  x: number;
  y: number;
}
export const FIT: View = { z: 1, x: 0, y: 0 };
export const MAX_ZOOM = 12;

/** Keep the view inside the picture (video + editor margin); at 100% this is always the whole picture. */
export function clampView(v: View, pad: Pad, size: { w: number; h: number }): View {
  const z = Math.min(MAX_ZOOM, Math.max(1, v.z));
  const axis = (at: number, before: number, len: number, after: number) => {
    const total = before + len + after;
    return Math.min(Math.max(at, -before), -before + total * (1 - 1 / z));
  };
  return { z, x: axis(v.x, pad.l, size.w, pad.r), y: axis(v.y, pad.t, size.h, pad.b) };
}

/** Zoom by `factor`, keeping the video point `at` in the same place on screen. */
export function zoomAt(v: View, factor: number, at: Pt): View {
  const z = Math.min(MAX_ZOOM, Math.max(1, v.z * factor));
  return { z, x: at.x - ((at.x - v.x) * v.z) / z, y: at.y - ((at.y - v.y) * v.z) / z };
}
