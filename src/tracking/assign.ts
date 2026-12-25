/**
 * Cheapest one-to-one assignment (Hungarian algorithm). `cost[i][j]` may be Infinity for impossible
 * pairs; leaving row i without a partner costs `miss(i)`. Returns the column for each row, or -1.
 */
export function assign(cost: number[][], columns: number, miss: (row: number) => number): number[] {
  const n = cost.length;
  if (!n) return [];
  // every row also gets a column of its own that means "no partner"
  const m = columns + n;
  const BIG = 1e6;
  const at = (i: number, j: number) => (j < columns ? Math.min(cost[i][j], BIG) : j - columns === i ? miss(i) : BIG);
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  /** row (1-based) matched to each column, 0 = none */
  const row = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    row[0] = i;
    let j0 = 0;
    const min = new Float64Array(m + 1).fill(Infinity);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = row[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const c = at(i0 - 1, j - 1) - u[i0] - v[j];
        if (c < min[j]) {
          min[j] = c;
          way[j] = j0;
        }
        if (min[j] < delta) {
          delta = min[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[row[j]] += delta;
          v[j] -= delta;
        } else min[j] -= delta;
      }
      j0 = j1;
    } while (row[j0] !== 0);
    do {
      const j1 = way[j0];
      row[j0] = row[j1];
      j0 = j1;
    } while (j0);
  }
  const out = new Array<number>(n).fill(-1);
  for (let j = 1; j <= columns; j++) if (row[j] && cost[row[j] - 1][j - 1] < BIG) out[row[j] - 1] = j - 1;
  return out;
}
