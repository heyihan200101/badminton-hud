import type { Key, Pt } from '../types';

/** Least-squares polynomial fit; returns coefficients c0..c_deg. */
function polyfit(ts: number[], vs: number[], deg: number): number[] {
  const m = deg + 1;
  const A = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  const b = new Array<number>(m).fill(0);
  for (let i = 0; i < ts.length; i++) {
    const pw: number[] = [1];
    for (let k = 1; k < 2 * m; k++) pw.push(pw[k - 1] * ts[i]);
    for (let r = 0; r < m; r++) {
      b[r] += pw[r] * vs[i];
      for (let c = 0; c < m; c++) A[r][c] += pw[r + c];
    }
  }
  // Gaussian elimination
  for (let c = 0; c < m; c++) {
    let piv = c;
    for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    [b[c], b[piv]] = [b[piv], b[c]];
    if (Math.abs(A[c][c]) < 1e-12) return [];
    for (let r = 0; r < m; r++) {
      if (r === c) continue;
      const k = A[r][c] / A[c][c];
      for (let j = c; j < m; j++) A[r][j] -= k * A[c][j];
      b[r] -= k * b[c];
    }
  }
  return b.map((v, i) => v / A[i][i]);
}

const evalPoly = (c: number[], t: number) => c.reduce((acc, ci, i) => acc + ci * t ** i, 0);

/**
 * Predict the shuttle across an unseen gap (e.g. a high clear that leaves the frame).
 * Fits a parabola in image space to the visible keys just before and just after the gap
 * (gravity makes the flight roughly parabolic on screen), then corrects it so it passes
 * exactly through the two keys bordering the gap.
 * Returns a function u∈[0,1] → point, or null if there is not enough data.
 */
export function gapPredictor(before: Key[], after: Key[]): ((u: number) => Pt) | null {
  const a = before[before.length - 1];
  const b = after[0];
  if (!a || !b || before.length + after.length < 4) return null;
  const span = b.f - a.f;
  const pts = [...before, ...after];
  const ts = pts.map((k) => (k.f - a.f) / span);
  const deg = 2;
  const cx = polyfit(ts, pts.map((k) => k.x), deg);
  const cy = polyfit(ts, pts.map((k) => k.y), deg);
  if (!cx.length || !cy.length) return null;
  const ex0 = a.x - evalPoly(cx, 0);
  const ey0 = a.y - evalPoly(cy, 0);
  const ex1 = b.x - evalPoly(cx, 1);
  const ey1 = b.y - evalPoly(cy, 1);
  return (u: number) => ({
    x: evalPoly(cx, u) + (1 - u) * ex0 + u * ex1,
    y: evalPoly(cy, u) + (1 - u) * ey0 + u * ey1,
  });
}
