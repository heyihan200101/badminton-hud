import type { Detection, Pt } from '../types';
import { COURT_L, COURT_W } from '../calibration/court';
import { isVisible, pxPerMeter, toCourt } from '../calibration/calib';
import type { Court } from '../calibration/moves';
import type { Look } from './appearance';
import type { Candidate } from './tracker';

/** boxes ending this close to the lower edge go on below the picture */
const EDGE = 6;
/** wider than this (metres, measured where the box ends): somebody right in front of the camera */
const TOO_WIDE = 0.85;

/** What the picture of frame f says about each detected person. `look` reads the clothes; the legs may be out of sight. */
export function describe(
  dets: Detection[],
  court: Court,
  f: number,
  margin: number,
  H: number,
  look: (d: Detection, legs: boolean) => Look,
): Candidate[] {
  const calib = court.at(f);
  return dets.map((box) => {
    const feet: Pt = { x: box.x + box.w / 2, y: box.y + box.h };
    // not calibrated: px, but always those of the same picture, so that a camera move doesn't show
    const pos = calib ? toCourt(calib, feet) : court.toBase(f, feet);
    const inside =
      !calib || (pos.x > -margin && pos.x < COURT_W + margin && pos.y > -margin && pos.y < COURT_L + margin);
    const below = feet.y > H - EDGE;
    /** share of this box that is covered by people standing closer to the camera */
    let covered = 0;
    let hidden = false;
    for (const o of dets) {
      if (o === box || o.y + o.h <= feet.y) continue;
      const w = Math.min(o.x + o.w, box.x + box.w) - Math.max(o.x, box.x);
      const h = Math.min(o.y + o.h, feet.y) - Math.max(o.y, box.y);
      if (w <= 0 || h <= 0) continue;
      covered = Math.max(covered, (w * h) / (box.w * box.h));
      if (w > 0.5 * box.w && h > 0.05 * box.h) hidden = true;
    }
    const scale = calib && isVisible(calib, pos) ? pxPerMeter(calib, pos) : NaN;
    const close = below && box.w > TOO_WIDE * scale;
    const noFeet = below || hidden;
    const clean = covered < 0.15 && !box.cut;
    return { box, feet, court: pos, h: box.h, score: box.score, look: look(box, !noFeet), inside, close, below, noFeet, clean };
  });
}
