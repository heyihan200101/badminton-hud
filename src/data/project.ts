import type { Key, Player, Project } from '../types';
import { samplePlayer } from '../analysis/interp';
import { PLAYER_COLORS } from '../hud/theme';
import { rescaleViews } from '../calibration/moves';

export function defaultProject(): Project {
  return {
    version: 1,
    fps: 30,
    preset: 'full',
    calibPts: [],
    calibF: 0,
    camera: null,
    cameraAuto: true,
    courtFixes: [],
    numPlayers: 4,
    players: [0, 1, 2, 3].map(
      (i): Player => ({ id: i, label: `P${i + 1}`, name: `PLAYER ${i + 1}`, color: PLAYER_COLORS[i], health: 100, keys: [] }),
    ),
    shuttle: [],
    shuttleStep: 3,
    shuttleAutoAdvance: true,
    shuttleSmooth: 1,
    shuttlePredict: true,
    shuttleMargin: true,
    playerSmooth: 4,
    shotMode: 'auto',
    hud: {
      rings: true,
      healthBars: true,
      labels: true,
      speed: true,
      shots: true,
      shotTags: true,
      minimap: true,
      distance: true,
      shuttleTrail: true,
      courtLines: false,
      header: true,
      scale: 1,
      minimapCorner: 'br',
    },
    hp: { auto: true, perPoint: 20, perMeter: 0.5 },
    points: [],
    inF: null,
    outF: null,
  };
}

export const sortKeys = (keys: Key[]) => [...keys].sort((a, b) => a.f - b.f);

/** Insert or replace the key at k.f. */
export function upsertKey(keys: Key[], k: Key): Key[] {
  return sortKeys([...keys.filter((o) => o.f !== k.f), k]);
}

/**
 * Place a player key by hand. Estimated keys around it are dropped first: they were a guess
 * for the same gap, and keeping them would make the ring jump to the new key and back.
 */
export function placePlayerKey(keys: Key[], k: Key): Key[] {
  let lo = keys.findIndex((o) => o.f >= k.f);
  if (lo < 0) lo = keys.length;
  let hi = lo;
  while (hi < keys.length && keys[hi].pred) hi++;
  while (lo > 0 && keys[lo - 1].pred) lo--;
  return upsertKey([...keys.slice(0, lo), ...keys.slice(hi)], k);
}

/**
 * Place a shuttle key by hand. Automatic keys closer than `reach` frames go: the user corrects
 * a wrong stretch by clicking every `reach` frames, and what lies in between is just as wrong.
 */
export function placeShuttleKey(keys: Key[], k: Key, reach: number): Key[] {
  return upsertKey(keys.filter((o) => !(o.auto && Math.abs(o.f - k.f) < reach)), k);
}

/** End the shuttle path at frame f: also drops the automatic keys that would continue it right away. */
export function endShuttlePath(keys: Key[], f: number, fps: number): Key[] {
  let last = f;
  for (const k of sortKeys(keys)) {
    if (k.f <= f) continue;
    if (!k.auto || k.f - last > fps / 2) break;
    last = k.f;
    if (k.hidden) break;
  }
  return upsertKey(keys.filter((k) => k.f <= f || k.f > last), { f, x: 0, y: 0, hidden: true });
}

/** Put automatically found keys into a range: replaces earlier automatic keys, never the user's own. */
export function mergeFoundKeys(keys: Key[], found: Key[], startF: number, endF: number, reach: number, fps: number): Key[] {
  const keep = keys.filter((k) => !k.auto || k.f < startF || k.f > endF);
  const own = keep.filter((k) => !k.auto);
  const taken = new Set<number>();
  for (const k of own) for (let f = k.f - reach + 1; f < k.f + reach; f++) taken.add(f);
  let merged = sortKeys([...keep, ...found.filter((k) => !taken.has(k.f))]);
  // where the user ended the path it stays ended
  for (const k of own) if (k.hidden && k.f >= startF && k.f <= endF) merged = endShuttlePath(merged, k.f, fps);
  return merged;
}

export const removeKeyAt = (keys: Key[], f: number) => keys.filter((k) => k.f !== f);

/**
 * Fix an ID switch: from frame f onward, players a and b trade their tracks.
 * Anchor keys at f-1 keep the past untouched.
 */
function swapFrom(players: Player[], a: number, b: number, f: number): Player[] {
  const anchor = (pl: Player) => {
    let keys = pl.keys;
    const prev = samplePlayer(keys, f - 1);
    const cur = samplePlayer(keys, f);
    if (prev && f > 0) keys = upsertKey(keys, { f: f - 1, ...prev });
    if (cur) keys = upsertKey(keys, { f, ...cur });
    return keys;
  };
  const ka = anchor(players[a]);
  const kb = anchor(players[b]);
  const before = (ks: Key[]) => ks.filter((k) => k.f < f);
  const after = (ks: Key[]) => ks.filter((k) => k.f >= f);
  // if one player had no data before f, mark them hidden at f-1 doesn't matter; we keep it simple
  return players.map((pl, i) => {
    if (i === a) return { ...pl, keys: sortKeys([...before(ka), ...after(kb)]) };
    if (i === b) return { ...pl, keys: sortKeys([...before(kb), ...after(ka)]) };
    return pl;
  });
}

/** From frame f on (0 = everywhere) players a and b trade everything that belongs to the person: track, chosen shots, lost points. */
export function swapPlayers(p: Project, a: number, b: number, f: number): Project {
  const now = (i: number) => (i === a ? b : i === b ? a : i);
  return {
    ...p,
    players: swapFrom(p.players, a, b, f),
    shuttle: p.shuttle.map((k) => (k.f < f || k.by === undefined ? k : { ...k, by: now(k.by) })),
    points: p.points.map((o) => (o.f < f ? o : { ...o, losers: o.losers.map(now).sort((x, y) => x - y) })),
  };
}

/** Rescale all frame numbers when the fps setting changes. */
export function rescaleFps(p: Project, fps: number): Project {
  const k = fps / p.fps;
  const rs = (keys: Key[]) => {
    const m = new Map<number, Key>();
    for (const key of keys) m.set(Math.round(key.f * k), { ...key, f: Math.round(key.f * k) });
    return sortKeys([...m.values()]);
  };
  return {
    ...p,
    fps,
    players: p.players.map((pl) => ({ ...pl, keys: rs(pl.keys) })),
    shuttle: rs(p.shuttle),
    points: p.points.map((pt) => ({ ...pt, f: Math.round(pt.f * k) })),
    calibF: Math.round(p.calibF * k),
    camera: rescaleViews(p.camera, k),
    courtFixes: p.courtFixes.map((x) => ({ ...x, f: Math.round(x.f * k) })),
    inF: p.inF === null ? null : Math.round(p.inF * k),
    outF: p.outF === null ? null : Math.round(p.outF * k),
  };
}

const LS_PREFIX = 'badminton-hud:';

export function storageKey(file: File) {
  return `${LS_PREFIX}${file.name}:${file.size}`;
}

export function loadStored(key: string): Project | null {
  try {
    const s = localStorage.getItem(key);
    if (!s) return null;
    return mergeProject(JSON.parse(s));
  } catch {
    return null;
  }
}

export function saveStored(key: string, p: Project) {
  try {
    localStorage.setItem(key, JSON.stringify(p));
  } catch {
    /* quota exceeded: ignore */
  }
}

/** Accept older / partial JSON by filling missing fields from defaults. */
export function mergeProject(raw: Partial<Project>): Project {
  const d = defaultProject();
  return {
    ...d,
    ...raw,
    hud: { ...d.hud, ...(raw.hud ?? {}) },
    hp: { ...d.hp, ...(raw.hp ?? {}) },
    players: d.players.map((dp, i) => ({ ...dp, ...(raw.players?.[i] ?? {}) })),
    version: 1,
  };
}
