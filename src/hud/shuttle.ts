import { t } from '../i18n';
import { CYAN, labelFont, withAlpha } from './theme';

/**
 * Glowing shuttle marker with a fading motion trail. img is the interleaved shuttle series.
 * Predicted positions are drawn hollow; when the shuttle is outside the frame an edge arrow points to it.
 */
export function drawShuttle(
  ctx: CanvasRenderingContext2D,
  img: Float32Array,
  predicted: Uint8Array,
  f: number,
  s: number,
  trail: boolean,
  W: number,
  H: number,
) {
  const x = img[2 * f];
  const y = img[2 * f + 1];
  ctx.save();
  if (trail) {
    const len = 14;
    for (let i = 1; i < len; i++) {
      const a = f - i + 1;
      const b = f - i;
      if (b < 0) break;
      if (Number.isNaN(img[2 * a]) || Number.isNaN(img[2 * b])) break;
      const k = 1 - i / len;
      ctx.strokeStyle = withAlpha(CYAN, (predicted[a] ? 0.4 : 0.75) * k);
      ctx.lineWidth = 5 * s * k + 1;
      ctx.lineCap = 'round';
      ctx.shadowColor = CYAN;
      ctx.shadowBlur = 10 * s;
      ctx.beginPath();
      ctx.moveTo(img[2 * a], img[2 * a + 1]);
      ctx.lineTo(img[2 * b], img[2 * b + 1]);
      ctx.stroke();
    }
  }
  if (!Number.isNaN(x)) {
    const pred = !!predicted[f];
    ctx.shadowColor = CYAN;
    ctx.shadowBlur = 16 * s;
    if (!pred) {
      ctx.fillStyle = '#e9fdff';
      ctx.beginPath();
      ctx.arc(x, y, 4.5 * s, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = CYAN;
    ctx.lineWidth = 2 * s;
    if (pred) ctx.setLineDash([4 * s, 3 * s]);
    ctx.beginPath();
    ctx.arc(x, y, 9 * s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // off-screen indicator
    const m = 18 * s;
    if (x < 0 || y < 0 || x > W || y > H) {
      const cx = Math.min(W - m, Math.max(m, x));
      const cy = Math.min(H - m, Math.max(m, y));
      const ang = Math.atan2(y - cy, x - cx);
      ctx.translate(cx, cy);
      ctx.rotate(ang);
      ctx.fillStyle = CYAN;
      ctx.beginPath();
      ctx.moveTo(10 * s, 0);
      ctx.lineTo(-6 * s, -8 * s);
      ctx.lineTo(-2 * s, 0);
      ctx.lineTo(-6 * s, 8 * s);
      ctx.closePath();
      ctx.fill();
      ctx.rotate(-ang);
      const label = t(pred ? 'h.shuttlePred' : 'h.shuttleOff', { n: Math.round(Math.hypot(x - cx, y - cy)) });
      ctx.font = labelFont(label, 9 * s, 700);
      ctx.textAlign = cx > W / 2 ? 'right' : 'left';
      ctx.fillText(label, cx > W / 2 ? -14 * s : 14 * s, cy < H / 2 ? 18 * s : -12 * s);
    }
  }
  ctx.restore();
}
