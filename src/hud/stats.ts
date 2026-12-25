import type { Player } from '../types';
import { t } from '../i18n';
import { CYAN, MAGENTA, NEON, font, healthColor, labelFont, withAlpha } from './theme';
import { drawPanel, fitText, glowText, segmentBar } from './panel';

export function timecode(f: number, fps: number) {
  const t = f / fps;
  const m = Math.floor(t / 60);
  const sec = Math.floor(t % 60);
  const fr = Math.floor(f % Math.max(1, Math.round(fps)));
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(fr).padStart(2, '0')}`;
}

export function drawHeader(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, f: number, fps: number) {
  const w = 250 * s;
  const h = 46 * s;
  drawPanel(ctx, x, y, w, h, s, NEON);
  ctx.save();
  // blinking live dot
  ctx.fillStyle = Math.floor(f / (fps / 2)) % 2 ? '#ff3b3b' : 'rgba(255,59,59,0.35)';
  ctx.beginPath();
  ctx.arc(x + 16 * s, y + 17 * s, 4 * s, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  glowText(ctx, 'BADMINTON//HUD', x + 28 * s, y + 21 * s, NEON, 13 * s, s, 800);
  const line = `${t('h.time')} ${timecode(f, fps)}   ${t('h.frame')} ${String(f).padStart(5, '0')}`;
  ctx.save();
  ctx.font = labelFont(line, 10 * s, 600);
  ctx.fillStyle = withAlpha(CYAN, 0.9);
  ctx.fillText(line, x + 28 * s, y + 37 * s);
  ctx.restore();
  return h;
}

/** Per-player roster: label, name, distance covered, health. */
export function drawRoster(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  rows: { player: Player; hp: number; dist: number; present: boolean }[],
  showDist: boolean,
) {
  const rowH = 22 * s;
  const w = 250 * s;
  const h = 24 * s + rows.length * rowH;
  drawPanel(ctx, x, y, w, h, s, NEON, t(showDist ? 'h.playersDist' : 'h.players'));
  ctx.save();
  rows.forEach(({ player, hp, dist, present }, i) => {
    const ry = y + 24 * s + i * rowH;
    ctx.globalAlpha = present ? 1 : 0.45;
    ctx.fillStyle = player.color;
    ctx.shadowColor = player.color;
    ctx.shadowBlur = 8 * s;
    ctx.fillRect(x + 10 * s, ry + 3 * s, 24 * s, 14 * s);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#031008';
    ctx.font = font(10 * s, 800);
    ctx.textBaseline = 'middle';
    ctx.fillText(player.label, x + 13 * s, ry + 10.5 * s);
    ctx.fillStyle = '#d9ffe4';
    ctx.font = labelFont(player.name, 10 * s, 600);
    // Hangul sits higher on the line than the label and the bar beside it
    const down = /[\uac00-\ud7af]/.test(player.name) ? 1.2 * s : 0;
    ctx.fillText(fitText(ctx, player.name, 90 * s), x + 40 * s, ry + 10.5 * s + down);
    segmentBar(ctx, x + 136 * s, ry + 5 * s, 42 * s, 9 * s, hp / 100, healthColor(hp), s, 5);
    if (showDist) {
      ctx.textAlign = 'right';
      ctx.fillStyle = player.color;
      ctx.font = font(11 * s, 700);
      ctx.fillText(`${dist.toFixed(1)}m`, x + w - 10 * s, ry + 10.5 * s);
      ctx.textAlign = 'left';
    }
  });
  ctx.restore();
  return h;
}

/** Shuttle speed gauge + shot counter. */
export function drawSpeedShots(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  opts: { speed: number; peak: number; shots: number; showSpeed: boolean; showShots: boolean; hitFlash: number; calibrated: boolean; unseen: boolean },
) {
  const w = 250 * s;
  const h = (opts.showSpeed ? 70 : 0) * s + (opts.showShots ? 34 : 0) * s + 8 * s;
  drawPanel(ctx, x, y, w, h, s, CYAN, opts.showSpeed ? t('h.speed') : undefined);
  let cy = y;
  if (opts.showSpeed) {
    const has = Number.isFinite(opts.speed) && opts.calibrated;
    const txt = has ? `~${Math.round(opts.speed)}` : '---';
    glowText(ctx, txt, x + 12 * s, cy + 52 * s, CYAN, 30 * s, s, 800);
    ctx.save();
    ctx.font = font(30 * s, 800);
    const tw = ctx.measureText(txt).width;
    ctx.restore();
    glowText(ctx, 'KM/H', x + 18 * s + tw, cy + 52 * s, withAlpha(CYAN, 0.8), 11 * s, s, 700);
    const note = !opts.calibrated ? t('h.noCalib') : opts.unseen ? t('h.off') : t('h.peak', { n: Math.round(opts.peak) });
    ctx.save();
    ctx.font = labelFont(note, 9 * s, 600);
    ctx.fillStyle = withAlpha(CYAN, 0.85);
    ctx.textAlign = 'right';
    ctx.fillText(note, x + w - 10 * s, cy + 30 * s);
    ctx.restore();
    segmentBar(ctx, x + 12 * s, cy + 59 * s, w - 24 * s, 7 * s, has ? Math.min(1, opts.speed / 350) : 0, CYAN, s, 20);
    cy += 70 * s;
  }
  if (opts.showShots) {
    const flash = opts.hitFlash > 0;
    glowText(ctx, t('h.shots'), x + 12 * s, cy + 26 * s, NEON, 12 * s, s, 700);
    glowText(ctx, String(opts.shots).padStart(3, '0'), x + 70 * s, cy + 28 * s, NEON, 20 * s, s, 800);
    if (flash) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, opts.hitFlash);
      glowText(ctx, t('h.hit'), x + w - 12 * s, cy + 27 * s, MAGENTA, 18 * s, s, 900, 'right');
      ctx.restore();
    }
  }
  return h;
}
