import type { Project } from '../types';
import type { Calib } from '../calibration/calib';
import type { Derived } from '../analysis/derive';
import { renderHud } from '../hud/render';
import { font, withAlpha, CYAN } from '../hud/theme';
import { drawCourtLines, renderEditor, type EditorState } from './overlays';
import { t } from '../i18n';

/** Extra editor-only area around the video (video px), so off-frame shuttle positions can be clicked. */
export interface Pad {
  l: number;
  t: number;
  r: number;
  b: number;
}
export const NO_PAD: Pad = { l: 0, t: 0, r: 0, b: 0 };
export const marginPad = (w: number, h: number): Pad => ({
  l: Math.round(w * 0.08),
  r: Math.round(w * 0.08),
  t: Math.round(h * 0.45),
  b: Math.round(h * 0.06),
});

function drawMargin(ctx: CanvasRenderingContext2D, pad: Pad, W: number, H: number, s: number) {
  const CW = ctx.canvas.width;
  const CH = ctx.canvas.height;
  ctx.save();
  ctx.fillStyle = '#04090b';
  ctx.fillRect(0, 0, CW, CH);
  // faint grid so the off-frame area reads as "space"
  ctx.strokeStyle = 'rgba(0, 229, 255, 0.07)';
  ctx.lineWidth = 1;
  const step = 40 * s;
  ctx.beginPath();
  for (let x = pad.l % step; x < CW; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, CH);
  }
  for (let y = pad.t % step; y < CH; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(CW, y);
  }
  ctx.stroke();
  ctx.fillStyle = withAlpha(CYAN, 0.55);
  ctx.font = font(12 * s, 600);
  ctx.fillText(t('sh.offArea'), pad.l, pad.t - 10 * s);
  ctx.strokeStyle = withAlpha(CYAN, 0.6);
  ctx.setLineDash([6 * s, 4 * s]);
  ctx.strokeRect(pad.l - 0.5, pad.t - 0.5, W + 1, H + 1);
  ctx.restore();
}

/**
 * Compose one output frame: video → optional court lines → HUD → (editor-only) overlays.
 * `zoom` is the magnification the caller has already applied to `ctx` (editor only): markers and
 * guide lines are drawn that much smaller, so they keep their size on screen and don't hide the spot.
 */
export function renderScene(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement | HTMLCanvasElement | VideoFrame,
  frame: number,
  project: Project,
  derived: Derived,
  calib: Calib | null,
  ui: EditorState | null,
  pad: Pad = NO_PAD,
  zoom = 1,
) {
  const width = ctx.canvas.width - pad.l - pad.r;
  const height = ctx.canvas.height - pad.t - pad.b;
  // mid-seek the element has no decoded frame: keep the previous picture, 'seeked' redraws
  if (video instanceof HTMLVideoElement && (video.seeking || video.readyState < 2)) return;
  const s = width / 1280;
  const padded = pad.l || pad.t || pad.r || pad.b;
  if (padded) drawMargin(ctx, pad, width, height, s);
  else ctx.clearRect(0, 0, width, height);
  ctx.save();
  ctx.translate(pad.l, pad.t);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.drawImage(video, 0, 0, width, height);
  if (calib && project.hud.courtLines) drawCourtLines(ctx, calib, s / zoom, 0.55);
  // zoomed in to place court points: the enlarged HUD would only cover the lines
  if (!(ui?.mode === 'calibrate' && zoom > 1)) renderHud(ctx, { frame, project, derived, calib, width, height });
  ctx.restore();
  if (ui) renderEditor(ctx, frame, project, derived, calib, ui, s / zoom);
  ctx.restore();
}
