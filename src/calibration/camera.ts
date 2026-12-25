import type { Pt } from '../types';
import type { Calib } from './calib';
import { COURT_L, COURT_W } from './court';
import type { Court } from './moves';

/** Projects a point in the hall (court metres, z = height above the floor) into the picture. */
export type Camera = (x: number, y: number, z: number) => { x: number; y: number };

/** Where the camera stands and looks: a point (x, y, z) of the hall lies at r1·x + r2·y + up·z + pos, seen from it. */
interface Pose {
  focal: number;
  r1: number[];
  r2: number[];
  up: number[];
  pos: number[];
}

/**
 * The floor calibration also tells where the camera stands: the four court points fix its position, direction and
 * focal length, as long as the picture isn't cropped (optical axis in the middle, square pixels). With that, heights
 * can be calculated too. null = the points don't belong to a possible camera.
 */
function poseOf(calib: Calib, w: number, h: number): Pose | null {
  const cx = w / 2;
  const cy = h / 2;
  const H = calib.H;
  // columns of the homography, seen from the middle of the picture
  const col = (k: number) => [H[k] - cx * H[6 + k], H[3 + k] - cy * H[6 + k], H[6 + k]];
  const [a, b, t] = [col(0), col(1), col(2)];
  // the two court directions are perpendicular and equally long: two equations for u = 1 / focal length²
  const eqs = [
    [a[0] * b[0] + a[1] * b[1], a[2] * b[2]],
    [(a[0] ** 2 + a[1] ** 2 - b[0] ** 2 - b[1] ** 2) / 2, (a[2] ** 2 - b[2] ** 2) / 2],
  ];
  const u = -(eqs[0][0] * eqs[0][1] + eqs[1][0] * eqs[1][1]) / (eqs[0][0] ** 2 + eqs[1][0] ** 2);
  const focal = 1 / Math.sqrt(u);
  if (!(focal > 0.3 * w && focal < 6 * w)) return null;

  const unit = (v: number[]) => [v[0] / focal, v[1] / focal, v[2]];
  const size = (v: number[]) => Math.hypot(v[0], v[1], v[2]);
  let [r1, r2, pos] = [unit(a), unit(b), unit(t)];
  const s = ((size(r1) + size(r2)) / 2) * calib.wSign;
  [r1, r2, pos] = [r1, r2, pos].map((v) => v.map((q) => q / s));
  let up = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  // the camera is above the floor
  if (up[0] * pos[0] + up[1] * pos[1] + up[2] * pos[2] > 0) up = up.map((v) => -v);
  return { focal, r1, r2, up, pos };
}

export function cameraOf(calib: Calib, w: number, h: number): Camera | null {
  const pose = poseOf(calib, w, h);
  if (!pose) return null;
  const { focal, r1, r2, up, pos } = pose;
  const cx = w / 2;
  const cy = h / 2;
  return (x, y, z) => {
    const X = r1[0] * x + r2[0] * y + up[0] * z + pos[0];
    const Y = r1[1] * x + r2[1] * y + up[1] * z + pos[1];
    const Z = r1[2] * x + r2[2] * y + up[2] * z + pos[2];
    return Z > 0.1 ? { x: cx + (focal * X) / Z, y: cy + (focal * Y) / Z } : { x: NaN, y: NaN };
  };
}

/** a shuttle in play may be this far outside the lines (m) ... */
const REACH = 0.5;
/** ... and is hardly ever this close to the camera (m) */
const NEAREST = 3;

/**
 * Can something seen at point p of the picture of frame f be above the court? No, if the line of sight passes beside it
 * at every distance: then it belongs to the court next door. Without a usable calibration everything can.
 */
export function overCourt(court: Court, w: number, h: number): (f: number, p: Pt) => boolean {
  const poses = new Map<Calib, Pose | null>();
  return (f, p) => {
    const calib = court.at(f);
    if (!calib) return true;
    let pose = poses.get(calib);
    if (pose === undefined) poses.set(calib, (pose = poseOf(calib, w, h)));
    if (!pose) return true;
    const { focal, r1, r2, pos } = pose;
    const v = [(p.x - w / 2) / focal, (p.y - h / 2) / focal, 1];
    const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    // the line of sight on the floor plan: from the camera in direction (dx, dy)
    const [dx, dy] = [dot(r1, v), dot(r2, v)];
    let from = NEAREST / Math.hypot(dx, dy);
    let to = Infinity;
    for (const [at, d, size] of [[-dot(r1, pos), dx, COURT_W], [-dot(r2, pos), dy, COURT_L]]) {
      const [a, b] = [(-REACH - at) / d, (size + REACH - at) / d];
      from = Math.max(from, Math.min(a, b));
      to = Math.min(to, Math.max(a, b));
    }
    return from <= to;
  };
}
