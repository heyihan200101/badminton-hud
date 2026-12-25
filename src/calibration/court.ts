import type { PresetId, Pt } from '../types';

/** Doubles court, metres. x runs across the court (width), y runs along it (length). */
export const COURT_W = 6.1;
export const COURT_L = 13.4;
export const NET_Y = COURT_L / 2;
const SHORT_SVC = 1.98;
const LONG_SVC_DOUBLES = 0.76;
const SINGLES_INSET = 0.46;

const p = (x: number, y: number): Pt => ({ x, y });

export function courtLines(): [Pt, Pt][] {
  const W = COURT_W;
  const L = COURT_L;
  const s1 = NET_Y - SHORT_SVC;
  const s2 = NET_Y + SHORT_SVC;
  return [
    [p(0, 0), p(W, 0)],
    [p(0, L), p(W, L)],
    [p(0, 0), p(0, L)],
    [p(W, 0), p(W, L)],
    [p(SINGLES_INSET, 0), p(SINGLES_INSET, L)],
    [p(W - SINGLES_INSET, 0), p(W - SINGLES_INSET, L)],
    [p(0, s1), p(W, s1)],
    [p(0, s2), p(W, s2)],
    [p(0, LONG_SVC_DOUBLES), p(W, LONG_SVC_DOUBLES)],
    [p(0, L - LONG_SVC_DOUBLES), p(W, L - LONG_SVC_DOUBLES)],
    [p(W / 2, 0), p(W / 2, s1)],
    [p(W / 2, s2), p(W / 2, L)],
  ];
}

export const NET_LINE: [Pt, Pt] = [p(0, NET_Y), p(COURT_W, NET_Y)];

export interface Preset {
  pts: Pt[];
}

/**
 * Reference quadrilaterals the user can click. "Full court" is the 4 outer corners;
 * the half-court presets help when part of the court is outside the frame. Names and hints: i18n.ts.
 */
export const PRESETS: Record<PresetId, Preset> = {
  full: {
    pts: [p(0, 0), p(COURT_W, 0), p(COURT_W, COURT_L), p(0, COURT_L)],
  },
  halfA: {
    pts: [p(0, 0), p(COURT_W, 0), p(COURT_W, NET_Y), p(0, NET_Y)],
  },
  halfB: {
    pts: [p(0, NET_Y), p(COURT_W, NET_Y), p(COURT_W, COURT_L), p(0, COURT_L)],
  },
  service: {
    pts: [p(0, NET_Y - SHORT_SVC), p(COURT_W, NET_Y - SHORT_SVC), p(COURT_W, NET_Y + SHORT_SVC), p(0, NET_Y + SHORT_SVC)],
  },
};

export const POINT_NAMES = ['A', 'B', 'C', 'D'];
