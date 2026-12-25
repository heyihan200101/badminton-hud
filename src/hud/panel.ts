import { NEON, PANEL_BG, labelFont, textFont, withAlpha } from './theme';

/** Dark translucent panel with neon corner brackets and an optional title tab. */
export function drawPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: number,
  accent = NEON,
  title?: string,
) {
  ctx.save();
  ctx.fillStyle = PANEL_BG;
  ctx.beginPath();
  const c = 8 * s; // chamfer
  ctx.moveTo(x + c, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - c);
  ctx.lineTo(x + w - c, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + c);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = withAlpha(accent, 0.35);
  ctx.lineWidth = Math.max(1, s);
  ctx.stroke();

  // corner brackets
  const b = 12 * s;
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2 * s;
  ctx.shadowColor = accent;
  ctx.shadowBlur = 8 * s;
  ctx.beginPath();
  ctx.moveTo(x + w - b, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + b);
  ctx.moveTo(x, y + h - b);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x + b, y + h);
  ctx.stroke();

  if (title) {
    ctx.shadowBlur = 6 * s;
    ctx.fillStyle = accent;
    ctx.font = labelFont(title, 10 * s, 700);
    ctx.textBaseline = 'top';
    ctx.fillText(title, x + 10 * s, y + 7 * s);
  }
  ctx.restore();
}

export function glowText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
  px: number,
  s: number,
  weight = 700,
  align: CanvasTextAlign = 'left',
) {
  ctx.save();
  ctx.font = textFont(text, px, weight);
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 10 * s;
  ctx.fillText(text, x, y);
  ctx.restore();
}

const fitted = new Map<string, string>();

/** The text, cut with an ellipsis where it is wider than maxW in the current font. */
export function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number) {
  // measured once, not for every frame
  const key = `${ctx.font}|${maxW}|${text}`;
  let out = fitted.get(key);
  if (out === undefined) {
    out = text;
    const chars = Array.from(text);
    while (chars.length && ctx.measureText(out).width > maxW) {
      chars.pop();
      out = `${chars.join('').trimEnd()}…`;
    }
    if (fitted.size > 200) fitted.clear();
    fitted.set(key, out);
  }
  return out;
}

/** Segmented bar (health, speed gauge). */
export function segmentBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  frac: number,
  color: string,
  s: number,
  segments = 10,
) {
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(x, y, w, h);
  const gap = Math.max(1, 1.5 * s);
  const sw = (w - gap * (segments + 1)) / segments;
  const lit = frac * segments;
  for (let i = 0; i < segments; i++) {
    const fill = Math.max(0, Math.min(1, lit - i));
    if (fill <= 0) break;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 6 * s;
    ctx.fillRect(x + gap + i * (sw + gap), y + gap, sw * fill, h - 2 * gap);
  }
  ctx.shadowBlur = 0;
  ctx.strokeStyle = withAlpha(color, 0.6);
  ctx.lineWidth = Math.max(1, s);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}
