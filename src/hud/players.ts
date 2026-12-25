import type { Player, Pt, ShotType } from '../types';
import { projectCircle, type Calib } from '../calibration/calib';
import { font, healthColor, labelFont, textFont, withAlpha } from './theme';
import { fitText, glowText, segmentBar } from './panel';
import type { HudSettings } from '../types';
import { t } from '../i18n';

export interface PlayerDraw {
  player: Player;
  feet: Pt;
  court: Pt | null;
  bodyPx: number;
  /** position is estimated (player lost by the detector) */
  predicted: boolean;
  hp: number;
  /** recently lost point, age 0..1 */
  damage: { amount: number; age: number } | null;
  /** shot just played: seconds since then, and of the `life` it stays */
  shot: { type: ShotType | null; speed: number; age: number; life: number } | null;
}

/** space that the health bar and the name tag take above the head */
const tagHeight = (hud: HudSettings) => 10 + (hud.healthBars ? 9 : 0) + (hud.labels ? 16 : hud.healthBars ? 12 : 0);
const SHOT_H = 40;

function polyPath(ctx: CanvasRenderingContext2D, pts: Pt[]) {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
}

/** Glowing floor ring under the player's feet (perspective-correct when calibrated). */
export function drawRing(ctx: CanvasRenderingContext2D, d: PlayerDraw, calib: Calib | null, s: number, frame: number) {
  const color = d.player.color;
  ctx.save();
  let outer: Pt[];
  let inner: Pt[];
  if (calib && d.court) {
    outer = projectCircle(calib, d.court, 0.5);
    inner = projectCircle(calib, d.court, 0.34);
  } else {
    const rx = d.bodyPx * 0.3;
    const mk = (k: number) =>
      Array.from({ length: 40 }, (_, i) => {
        const a = (i / 40) * Math.PI * 2;
        return { x: d.feet.x + Math.cos(a) * rx * k, y: d.feet.y + Math.sin(a) * rx * k * 0.32 };
      });
    outer = mk(1);
    inner = mk(0.68);
  }
  if (outer.some((p) => !Number.isFinite(p.x))) {
    ctx.restore();
    return;
  }
  if (d.predicted) {
    // estimated position: a single dashed ring, like the predicted shuttle
    ctx.shadowColor = color;
    ctx.shadowBlur = 8 * s;
    ctx.strokeStyle = withAlpha(color, 0.75);
    ctx.lineWidth = 2.5 * s;
    ctx.setLineDash([7 * s, 7 * s]);
    polyPath(ctx, outer);
    ctx.stroke();
    ctx.restore();
    return;
  }
  // soft fill
  polyPath(ctx, outer);
  ctx.fillStyle = withAlpha(color, 0.16);
  ctx.fill();
  // glowing outer ring
  ctx.shadowColor = color;
  ctx.shadowBlur = 18 * s;
  ctx.strokeStyle = color;
  ctx.lineWidth = 3 * s;
  polyPath(ctx, outer);
  ctx.stroke();
  // rotating dashed inner ring
  ctx.shadowBlur = 8 * s;
  ctx.lineWidth = 2 * s;
  ctx.setLineDash([8 * s, 6 * s]);
  ctx.lineDashOffset = -frame * 0.8 * s;
  ctx.strokeStyle = withAlpha(color, 0.85);
  polyPath(ctx, inner);
  ctx.stroke();
  ctx.restore();
}

/** Name tag + segmented health bar floating above the head. */
export function drawTag(ctx: CanvasRenderingContext2D, d: PlayerDraw, hud: HudSettings, s: number) {
  const { player } = d;
  const top = d.feet.y - d.bodyPx - 10 * s;
  const w = 86 * s;
  const x = d.feet.x - w / 2;
  ctx.save();
  let y = top;
  if (hud.healthBars) {
    const bh = 9 * s;
    y -= bh;
    segmentBar(ctx, x, y, w, bh, d.hp / 100, healthColor(d.hp), s, 10);
    ctx.font = font(9 * s, 700);
    ctx.fillStyle = '#e8fff0';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`HP ${Math.round(d.hp)}`, x + w, y - 2 * s);
    if (d.damage) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, 2.5 * (1 - d.damage.age));
      const up = d.shot && hud.shotTags ? SHOT_H : 0;
      glowText(ctx, `-${d.damage.amount}`, d.feet.x, y - (16 + up + 26 * d.damage.age) * s, '#ff3b3b', 20 * s, s, 900, 'center');
      ctx.restore();
    }
  }
  if (hud.labels) {
    ctx.font = font(11 * s, 800);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const label = player.label;
    const lw = ctx.measureText(label).width + 8 * s;
    const ly = y - 2 * s;
    ctx.fillStyle = player.color;
    ctx.shadowColor = player.color;
    ctx.shadowBlur = 8 * s;
    ctx.fillRect(x, ly - 14 * s, lw, 14 * s);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#031008';
    ctx.fillText(label, x + 4 * s, ly - 1 * s);
    if (!hud.healthBars) {
      ctx.fillStyle = player.color;
      ctx.font = labelFont(player.name, 9 * s, 600);
      ctx.fillText(fitText(ctx, player.name, 100 * s), x + lw + 4 * s, ly - 2 * s);
    }
  }
  // small pointer down to the player
  ctx.strokeStyle = withAlpha(player.color, 0.7);
  ctx.lineWidth = 1.5 * s;
  ctx.beginPath();
  ctx.moveTo(d.feet.x - 5 * s, top + 1 * s);
  ctx.lineTo(d.feet.x, top + 7 * s);
  ctx.lineTo(d.feet.x + 5 * s, top + 1 * s);
  ctx.stroke();
  ctx.restore();
}

const SHOT_COLOR: Record<ShotType, string> = {
  serve: '#d9ffe4',
  clear: '#5ab8ff',
  smash: '#ff4b3e',
  drop: '#ffe14d',
  net: '#c58bff',
  lift: '#5affc0',
  drive: '#ffa53d',
};

/** Kind and speed of the shot, popping up above the hitter's head and fading away. */
export function drawShotTag(ctx: CanvasRenderingContext2D, d: PlayerDraw, hud: HudSettings, s: number, width: number) {
  const { shot } = d;
  if (!shot || (!shot.type && !(shot.speed > 0))) return;
  const name = shot.type ? t(`shot.${shot.type}`) : '';
  const speed = shot.speed > 0 ? `${Math.round(shot.speed)} km/h` : '';
  const color = shot.type ? SHOT_COLOR[shot.type] : '#ffffff';
  const pop = Math.min(1, 0.6 + shot.age / 0.12);
  ctx.save();
  ctx.globalAlpha = Math.min(1, (shot.life - shot.age) / 0.3);
  ctx.font = textFont(name, 20 * s, 900);
  let w = ctx.measureText(name).width;
  ctx.font = font(15 * s, 800);
  w = Math.max(w, ctx.measureText(speed).width) + 16 * s;
  const h = (name && speed ? SHOT_H : SHOT_H / 2 + 4) * s;
  // inside the picture, also for players at its edge
  const x = Math.max(w / 2, Math.min(width - w / 2, d.feet.x));
  const bottom = Math.max(h, d.feet.y - d.bodyPx - tagHeight(hud) * s);
  ctx.translate(x, bottom);
  ctx.scale(pop, pop);
  ctx.fillStyle = 'rgba(4, 12, 14, 0.55)';
  ctx.fillRect(-w / 2, -h, w, h - 2 * s);
  ctx.fillStyle = color;
  ctx.fillRect(-w / 2, -2 * s, w, 2 * s);
  if (name) glowText(ctx, name, 0, -h + 18 * s, color, 20 * s, s, 900, 'center');
  if (speed) glowText(ctx, speed, 0, -7 * s, '#ffffff', 15 * s, s * 0.6, 800, 'center');
  ctx.restore();
}
