export const NEON = '#39ff14';
export const CYAN = '#00e5ff';
export const MAGENTA = '#ff3df2';
export const AMBER = '#ffb020';
export const PANEL_BG = 'rgba(4, 12, 14, 0.62)';
const LATIN = 'ui-monospace, "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono"';
const CHINESE = '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC"';
const KOREAN = '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", "Noto Sans CJK KR"';
// Both in every language: a player's name need not be in the one of the program. Chinese first: its fonts
// have no Hangul, while the Korean ones know only some of the Chinese characters and would mix two faces in a name.
const FONT = `${LATIN}, ${CHINESE}, ${KOREAN}, monospace`;
export const PLAYER_COLORS = [NEON, CYAN, MAGENTA, AMBER];

export function font(px: number, weight = 600) {
  return `${weight} ${Math.round(px)}px ${FONT}`;
}

/** Chinese characters or Hangul */
export const isCjk = (text: string) => /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(text);

/** Font for a text that may be Chinese or Korean: when small, bold fills up their fine strokes (the few heavy words stand it longer). */
export const textFont = (text: string, px: number, weight: number) =>
  font(px, px < (weight > 700 ? 16 : 20) && isCjk(text) ? 500 : weight);

/** The same for a small label: Chinese characters and Hangul need more pixels than Latin letters to be readable. */
export const labelFont = (text: string, px: number, weight: number) => textFont(text, isCjk(text) ? px * 1.2 : px, weight);

export function withAlpha(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export function healthColor(h: number) {
  if (h > 60) return NEON;
  if (h > 30) return '#ffe14d';
  return '#ff3b3b';
}
