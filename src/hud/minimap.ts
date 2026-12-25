import type { Player } from '../types';
import { COURT_L, COURT_W, NET_LINE, courtLines } from '../calibration/court';
import { t } from '../i18n';
import { CYAN, NEON, font, isCjk, labelFont, withAlpha } from './theme';
import { drawPanel } from './panel';

/**
 * Mini court map. The court is drawn lying horizontally: court length (y) runs left→right.
 */
export function drawMinimap(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  s: number,
  players: { player: Player; court: { x: number; y: number } | null }[],
  shuttleCourt: Float32Array,
  f: number,
  calibrated: boolean,
) {
  const pad = 12 * s;
  const titleH = 18 * s;
  const cw = w - 2 * pad;
  const ch = cw * (COURT_W / COURT_L);
  const h = ch + 2 * pad + titleH;
  drawPanel(ctx, x, y, w, h, s, CYAN, t('h.map'));
  const ox = x + pad;
  const oy = y + pad + titleH;
  const map = (p: { x: number; y: number }) => ({ x: ox + (p.y / COURT_L) * cw, y: oy + (p.x / COURT_W) * ch });

  ctx.save();
  ctx.fillStyle = 'rgba(0, 229, 255, 0.06)';
  ctx.fillRect(ox, oy, cw, ch);
  ctx.strokeStyle = withAlpha(NEON, 0.55);
  ctx.lineWidth = Math.max(1, s);
  ctx.beginPath();
  for (const [a, b] of courtLines()) {
    const pa = map(a);
    const pb = map(b);
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
  }
  ctx.stroke();
  // net
  const n0 = map(NET_LINE[0]);
  const n1 = map(NET_LINE[1]);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2 * s;
  ctx.shadowColor = '#ffffff';
  ctx.shadowBlur = 6 * s;
  ctx.beginPath();
  ctx.moveTo(n0.x, n0.y - 3 * s);
  ctx.lineTo(n1.x, n1.y + 3 * s);
  ctx.stroke();

  if (!calibrated) {
    const msg = t('h.calibrate');
    ctx.shadowBlur = 0;
    ctx.font = labelFont(msg, 9 * s, 600);
    ctx.textAlign = 'center';
    if (isCjk(msg)) {
      // the fine strokes can't be read across the net line
      const tw = ctx.measureText(msg).width + 10 * s;
      ctx.fillStyle = 'rgba(4, 22, 24, 0.9)';
      ctx.fillRect(ox + (cw - tw) / 2, oy + ch / 2 - 9 * s, tw, 17 * s);
    }
    ctx.fillStyle = withAlpha(CYAN, 0.8);
    ctx.fillText(msg, ox + cw / 2, oy + ch / 2 + 3 * s);
    ctx.restore();
    return h;
  }

  ctx.beginPath();
  ctx.rect(ox - 6 * s, oy - 6 * s, cw + 12 * s, ch + 12 * s);
  ctx.clip();

  // shuttle trail + dot
  ctx.shadowColor = CYAN;
  ctx.shadowBlur = 8 * s;
  for (let i = 1; i < 20; i++) {
    const a = f - i + 1;
    const b = f - i;
    if (b < 0 || Number.isNaN(shuttleCourt[2 * a]) || Number.isNaN(shuttleCourt[2 * b])) break;
    const pa = map({ x: shuttleCourt[2 * a], y: shuttleCourt[2 * a + 1] });
    const pb = map({ x: shuttleCourt[2 * b], y: shuttleCourt[2 * b + 1] });
    ctx.strokeStyle = withAlpha(CYAN, 0.8 * (1 - i / 20));
    ctx.lineWidth = 2 * s;
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.stroke();
  }
  if (!Number.isNaN(shuttleCourt[2 * f])) {
    const p = map({ x: shuttleCourt[2 * f], y: shuttleCourt[2 * f + 1] });
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3 * s, 0, Math.PI * 2);
    ctx.fill();
  }

  for (const { player, court } of players) {
    if (!court) continue;
    const p = map(court);
    ctx.shadowColor = player.color;
    ctx.shadowBlur = 10 * s;
    ctx.fillStyle = player.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 5 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#021006';
    ctx.font = font(6.5 * s, 800);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(player.id + 1), p.x, p.y + 0.5 * s);
  }
  ctx.restore();
  return h;
}
