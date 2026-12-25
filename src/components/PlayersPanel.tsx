import { useEffect, useState } from 'react';
import type { Project } from '../types';
import type { Calib } from '../calibration/calib';
import { swapPlayers } from '../data/project';
import { QUALITY, type Quality } from '../tracking/presets';
import type { TrackOptions } from '../tracking/run';
import { npuDevice, type Compute } from '../tracking/session';
import { t, type Msg } from '../i18n';

export type PlayerTool = 'place' | 'fix';

export interface TrackState {
  running: boolean;
  done: number;
  total: number;
  message: Msg | null;
}

interface Props {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  frame: number;
  n: number;
  selected: number;
  setSelected: (i: number) => void;
  tool: PlayerTool;
  setTool: (t: PlayerTool) => void;
  calib: Calib | null;
  track: TrackState;
  /** another job is using the graphics card */
  blocked: boolean;
  onTrack: (o: TrackOptions) => void;
  onCancelTrack: () => void;
  onHideFromHere: () => void;
  onDeleteKey: () => void;
}

export function PlayersPanel(props: Props) {
  const { project, update, selected, setSelected, tool, setTool, track, calib } = props;
  const [range, setRange] = useState<'all' | 'inout' | 'next10'>(project.inF !== null || project.outF !== null ? 'inout' : 'next10');
  const [quality, setQuality] = useState<Quality>('accurate');
  const [stride, setStride] = useState(QUALITY.accurate.stride);
  const [minScore, setMinScore] = useState(QUALITY.accurate.minScore);
  const [margin, setMargin] = useState(1.2);
  const [swapAll, setSwapAll] = useState(false);
  const [chosen, setCompute] = useState<Compute | null>(null);
  const [npu, setNpu] = useState<string | null>(null);
  useEffect(() => void npuDevice().then(setNpu), []);
  const compute = chosen ?? (npu ? 'npu' : 'gpu');

  const setPlayer = (i: number, patch: Partial<Project['players'][number]>) =>
    update((p) => ({ ...p, players: p.players.map((pl, j) => (j === i ? { ...pl, ...patch } : pl)) }));

  const start = () => {
    let startF = 0;
    let endF = props.n - 1;
    if (range === 'inout') {
      startF = project.inF ?? 0;
      endF = project.outF ?? props.n - 1;
    } else if (range === 'next10') {
      startF = props.frame;
      endF = Math.min(props.n - 1, props.frame + Math.round(project.fps * 10));
    }
    props.onTrack({ startF, endF, stride, quality, compute, minScore, margin });
  };

  return (
    <div className="panel">
      <h3>{t('pl.title')}</h3>
      <div className="row">
        <span>{t('pl.count')}</span>
        <div className="seg">
          {[2, 4].map((k) => (
            <button key={k} className={project.numPlayers === k ? 'on' : ''} onClick={() => update((p) => ({ ...p, numPlayers: k as 2 | 4 }))}>
              {k}
            </button>
          ))}
        </div>
      </div>
      {project.players.slice(0, project.numPlayers).map((pl, i) => (
        <div key={i} className={`player-row ${selected === i ? 'sel' : ''}`} onClick={() => setSelected(i)} data-testid={`player-row-${i}`}>
          <span className="chip" style={{ background: pl.color }}>
            {pl.label}
          </span>
          <input className="name" value={pl.name} maxLength={14} onChange={(e) => setPlayer(i, { name: e.target.value.toUpperCase() })} />
          <input
            type="range"
            min={0}
            max={100}
            value={pl.health}
            title={t('pl.hpStart')}
            onChange={(e) => setPlayer(i, { health: Number(e.target.value) })}
          />
          <span className="num">{pl.health}</span>
          <span className="keys" title={t('pl.keyframes')}>
            {pl.keys.length}k
          </span>
        </div>
      ))}

      <h3>{t('tr.title')}</h3>
      <p className="muted">{t('tr.intro', { n: project.numPlayers })}</p>
      {!calib && <p className="bad">{t('tr.needCal')}</p>}
      <label>
        {t('range')}
        <select value={range} onChange={(e) => setRange(e.target.value as typeof range)}>
          <option value="next10">{t('range.next10')}</option>
          <option value="inout">{t('range.inout')}</option>
          <option value="all">{t('range.all')}</option>
        </select>
      </label>
      <label>
        {t('tr.quality')}
        <select
          value={quality}
          data-testid="quality"
          onChange={(e) => {
            const q = e.target.value as Quality;
            setQuality(q);
            setStride(QUALITY[q].stride);
            setMinScore(QUALITY[q].minScore);
          }}
        >
          {(Object.keys(QUALITY) as Quality[]).map((q) => (
            <option key={q} value={q}>
              {t(`quality.${q}`)}
            </option>
          ))}
        </select>
      </label>
      <p className="muted small">{t(`quality.${quality}.note`)}</p>
      <div className="grid2">
        <label>
          {t('tr.stride')}
          <input type="number" min={1} max={10} value={stride} onChange={(e) => setStride(Math.max(1, Number(e.target.value)))} />
        </label>
        <label>
          {t('tr.minScore')}
          <input type="number" step={0.05} min={0.1} max={0.9} value={minScore} onChange={(e) => setMinScore(Number(e.target.value))} />
        </label>
        <label>
          {t('tr.compute')}
          <select value={compute} onChange={(e) => setCompute(e.target.value as Compute)} data-testid="compute">
            {npu && <option value="npu">{t('tr.npu')}</option>}
            <option value="gpu">{t('tr.gpu')}</option>
            <option value="cpu">{t('tr.cpu')}</option>
          </select>
        </label>
        <label>
          {t('tr.margin')}
          <input type="number" step={0.1} min={0} max={4} value={margin} onChange={(e) => setMargin(Number(e.target.value))} />
        </label>
      </div>
      {track.running ? (
        <>
          <progress value={track.done} max={Math.max(1, track.total)} />
          <div className="row">
            <span className="muted">{track.message && t(...track.message)}</span>
            <button onClick={props.onCancelTrack}>{t('stop')}</button>
          </div>
        </>
      ) : (
        <>
          <button className="primary" disabled={!calib || props.blocked} onClick={start} data-testid="run-tracking">
            {t('tr.run', { n: project.numPlayers })}
          </button>
          {track.message && <p className="muted" data-testid="track-msg">{t(...track.message)}</p>}
        </>
      )}

      <h3>{t('sw.title')}</h3>
      <div className="row wrap">
        <span>{t('sw.with', { p: project.players[selected].label })}</span>
        {project.players.slice(0, project.numPlayers).map(
          (pl, i) =>
            i !== selected && (
              <button key={i} disabled={track.running} onClick={() => update((p) => swapPlayers(p, selected, i, swapAll ? 0 : props.frame))} data-testid={`swap-${i}`}>
                ⇄ {pl.label}
              </button>
            ),
        )}
      </div>
      <div className="seg">
        <button className={swapAll ? '' : 'on'} onClick={() => setSwapAll(false)}>
          {t('sw.from')}
        </button>
        <button className={swapAll ? 'on' : ''} onClick={() => setSwapAll(true)} data-testid="swap-all">
          {t('range.all')}
        </button>
      </div>
      <p className="hint">{t('sw.hint')}</p>

      <h3>{t('pl.manual')}</h3>
      <div className="row">
        <span>{t('pl.tool')}</span>
        <div className="seg">
          <button className={tool === 'place' ? 'on' : ''} onClick={() => setTool('place')} data-testid="tool-place">
            {t('pl.place')}
          </button>
          <button className={tool === 'fix' ? 'on' : ''} onClick={() => setTool('fix')} data-testid="tool-fix">
            {t('pl.fix')}
          </button>
        </div>
      </div>
      <p className="hint">
        {t(tool === 'place' ? 'pl.placeHint' : 'pl.fixHint', { p: project.players[selected].label })}
      </p>
      <div className="row">
        <button onClick={props.onDeleteKey}>{t('pl.deleteKey')}</button>
        <button onClick={props.onHideFromHere}>{t('pl.hide')}</button>
        <button
          onClick={() => {
            if (confirm(t('pl.clearAsk', { p: project.players[selected].label }))) setPlayer(selected, { keys: [] });
          }}
        >
          {t('clear')}
        </button>
      </div>
      <label>
        {t('pl.smooth', { n: project.playerSmooth })}
        <input type="range" min={0} max={12} value={project.playerSmooth} onChange={(e) => update((p) => ({ ...p, playerSmooth: Number(e.target.value) }))} />
      </label>
    </div>
  );
}
