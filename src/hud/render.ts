import type { Corner, Project } from '../types';
import type { Calib } from '../calibration/calib';
import type { Derived } from '../analysis/derive';
import { drawRing, drawShotTag, drawTag, type PlayerDraw } from './players';
import { drawShuttle } from './shuttle';
import { drawMinimap } from './minimap';
import { drawHeader, drawRoster, drawSpeedShots } from './stats';

export interface HudInput {
  frame: number;
  project: Project;
  derived: Derived;
  calib: Calib | null;
  width: number;
  height: number;
}

const MINIMAP_W = 250;
/** seconds that the kind and speed of a shot stay above the head */
const SHOT_S = 1.5;

/** Draw the whole game-style HUD for one frame onto ctx (which already holds the video frame). */
export function renderHud(ctx: CanvasRenderingContext2D, inp: HudInput) {
  const { project: p, derived: d, calib, width, height } = inp;
  const f = Math.max(0, Math.min(d.n - 1, inp.frame));
  const hud = p.hud;
  const s = (width / 1280) * hud.scale;
  const m = 16 * s;

  // ---- in-scene elements
  const active = p.players.slice(0, p.numPlayers);
  const draws: PlayerDraw[] = [];
  active.forEach((player, i) => {
    const ser = d.players[i];
    if (!ser || Number.isNaN(ser.img[2 * f])) return;
    const court = Number.isNaN(ser.court[2 * f]) ? null : { x: ser.court[2 * f], y: ser.court[2 * f + 1] };
    draws.push({ player, feet: { x: ser.img[2 * f], y: ser.img[2 * f + 1] }, court, bodyPx: ser.h[f], predicted: !!ser.predicted[f], hp: d.hp[i][f], damage: damageAt(d, i, f, p), shot: shotAt(d, i, f, p.fps) });
  });
  // draw back-to-front so nearer players overlap farther ones
  draws.sort((a, b) => a.feet.y - b.feet.y);
  if (hud.rings) for (const dr of draws) drawRing(ctx, dr, calib, s, f);
  drawShuttle(ctx, d.shuttle.img, d.shuttle.predicted, f, s, hud.shuttleTrail, width, height);
  if (hud.healthBars || hud.labels) for (const dr of draws) drawTag(ctx, dr, hud, s);
  if (hud.shotTags) for (const dr of draws) drawShotTag(ctx, dr, hud, s, width);

  // ---- panels: left column
  let y = m;
  if (hud.header) y += drawHeader(ctx, m, y, s, f, p.fps) + 8 * s;
  if (hud.distance || hud.labels) {
    const rows = active.map((player, i) => ({
      player,
      hp: d.hp[i]?.[f] ?? player.health,
      dist: d.players[i]?.dist[f] ?? 0,
      present: !!d.players[i] && !Number.isNaN(d.players[i].img[2 * f]),
    }));
    y += drawRoster(ctx, m, y, s, rows, hud.distance) + 8 * s;
  }

  // ---- speed + shots, bottom-left (or top-left under the roster if the minimap takes bottom-left)
  if (hud.speed || hud.shots) {
    const shotF = lastShotBefore(d.shuttle.shotFrames, f);
    const hitFlash = shotF === null ? 0 : 1 - (f - shotF) / (p.fps * 0.6);
    const h = (hud.speed ? 70 : 0) * s + (hud.shots ? 34 : 0) * s + 8 * s;
    const py = hud.minimap && hud.minimapCorner === 'bl' ? y : height - m - h;
    drawSpeedShots(ctx, m, py, s, {
      speed: d.shuttle.speed[f],
      peak: d.shuttle.peak[f],
      shots: d.shuttle.shots[f],
      showSpeed: hud.speed,
      showShots: hud.shots,
      hitFlash,
      calibrated: !!calib,
      unseen: !!d.shuttle.unseen[f],
    });
  }

  if (hud.minimap) {
    const w = MINIMAP_W * s;
    const h = (w - 24 * s) * (6.1 / 13.4) + 24 * s + 18 * s;
    const { x, y: my } = cornerPos(hud.minimapCorner, w, h, width, height, m);
    drawMinimap(
      ctx,
      x,
      my,
      w,
      s,
      draws.map((dr) => ({ player: dr.player, court: dr.court })),
      d.shuttle.court,
      f,
      !!calib,
    );
  }
}

/** The "-20" that floats up for a second after a lost point. */
function damageAt(d: Derived, player: number, f: number, p: Project): PlayerDraw['damage'] {
  if (!p.hp.auto || !p.hp.perPoint) return null;
  const e = d.rallyEnds.findLast((r) => r.f < f && r.losers.includes(player));
  const age = e ? (f - e.f) / (p.fps * 1.2) : 1;
  return age < 1 ? { amount: p.hp.perPoint, age } : null;
}

/** The shot this player has just played. */
function shotAt(d: Derived, player: number, f: number, fps: number): PlayerDraw['shot'] {
  const e = d.shuttle.shotList.findLast((q) => q.f <= f && q.player === player);
  const age = e ? (f - e.f) / fps : SHOT_S;
  return e && age < SHOT_S ? { type: e.type, speed: e.speed, age, life: SHOT_S } : null;
}

function lastShotBefore(frames: number[], f: number): number | null {
  let best: number | null = null;
  for (const sf of frames) if (sf <= f && (best === null || sf > best)) best = sf;
  return best;
}

function cornerPos(c: Corner, w: number, h: number, W: number, H: number, m: number) {
  return {
    x: c === 'tl' || c === 'bl' ? m : W - m - w,
    y: c === 'tl' || c === 'tr' ? m : H - m - h,
  };
}
