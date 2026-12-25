export interface Pt {
  x: number;
  y: number;
}

export const SHOT_TYPES = ['serve', 'clear', 'smash', 'drop', 'net', 'lift', 'drive'] as const;
export type ShotType = (typeof SHOT_TYPES)[number];

/** A keyframe on a timeline. x/y are video pixel coordinates. */
export interface Key {
  f: number;
  x: number;
  y: number;
  /** optional on-screen body height in px (from the detector) */
  h?: number;
  /** marks "not visible from this frame on" */
  hidden?: boolean;
  /** shuttle only: a shot happened at this key; false = the user says there was none */
  hit?: boolean;
  /** players only: estimated while the detector had lost the player */
  pred?: boolean;
  /** shuttle only: found automatically, not placed or confirmed by the user */
  auto?: boolean;
  /** shuttle only: the shot was recognised automatically, not marked by the user */
  found?: boolean;
  /** shuttle only: kind of shot and hitter (player index) chosen by the user */
  shot?: ShotType;
  by?: number;
}

export interface Player {
  id: number;
  label: string;
  name: string;
  color: string;
  /** HP at the start of the video, 0..100 */
  health: number;
  keys: Key[];
}

export type PresetId = 'full' | 'halfA' | 'halfB' | 'service';
export type Corner = 'tl' | 'tr' | 'bl' | 'br';

export interface HudSettings {
  rings: boolean;
  healthBars: boolean;
  labels: boolean;
  speed: boolean;
  shots: boolean;
  /** kind and speed of a shot above the hitter's head */
  shotTags: boolean;
  minimap: boolean;
  distance: boolean;
  shuttleTrail: boolean;
  courtLines: boolean;
  header: boolean;
  scale: number;
  minimapCorner: Corner;
}

export interface HpSettings {
  /** false: the bars stay at the start value */
  auto: boolean;
  perPoint: number;
  perMeter: number;
}

/** A rally lost by the given players (indexes); nobody = not decided (auto) or no point (user). */
export interface LostPoint {
  f: number;
  losers: number[];
  /** recognised automatically, not chosen by the user */
  auto?: boolean;
}

/** A stretch of the video (frames a..b, both included) in which the camera stands still. */
export interface CameraView {
  a: number;
  b: number;
  /** court floor in the picture that calibPts belong to -> court floor in this view's picture, video px, 3x3 row by row */
  H: number[];
  /** the picture could not be matched any more: H is only the last one that was known */
  lost?: boolean;
}

/** The four court points in the picture of frame f, corrected by the user after a camera move. */
export interface CourtFix {
  f: number;
  pts: Pt[];
}

export interface Project {
  version: 1;
  fps: number;
  preset: PresetId;
  /** court points in the picture of frame calibF (and of its whole camera view) */
  calibPts: Pt[];
  calibF: number;
  /** where the camera stood, in order, without overlap; [] = it never moved, null = not checked yet */
  camera: CameraView[] | null;
  /** look for camera moves and correct the court for them */
  cameraAuto: boolean;
  courtFixes: CourtFix[];
  numPlayers: 2 | 4;
  players: Player[];
  shuttle: Key[];
  shuttleStep: number;
  shuttleAutoAdvance: boolean;
  shuttleSmooth: number;
  /** fill unseen gaps (out of frame) with a fitted flight curve */
  shuttlePredict: boolean;
  /** show a click area around the video in shuttle mode */
  shuttleMargin: boolean;
  playerSmooth: number;
  shotMode: 'auto' | 'manual';
  hud: HudSettings;
  hp: HpSettings;
  /** overrides / additions to the automatically detected rally ends */
  points: LostPoint[];
  inF: number | null;
  outF: number | null;
}

export type Mode = 'calibrate' | 'players' | 'shuttle' | 'hud' | 'export';

export interface Detection {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  /** cut off at the border of a detection tile: only a piece of the person */
  cut?: boolean;
}
