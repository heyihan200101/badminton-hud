import { useState } from 'react';
import { SHOT_TYPES, type Key, type Project, type ShotType } from '../types';
import type { Derived } from '../analysis/derive';
import type { ShuttleOptions } from '../tracking/shuttle';
import type { TrackState } from './PlayersPanel';
import { clearRallyMarks } from '../analysis/rally';
import { t, type Msg } from '../i18n';

interface Props {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  frame: number;
  n: number;
  derived: Derived;
  find: TrackState;
  /** another job (tracking, export) is using the video */
  blocked: boolean;
  onFind: (o: ShuttleOptions) => void;
  /** recognising shots and rally ends in the path */
  marks: { running: boolean; message: Msg | null };
  onMarks: () => void;
  onCancelFind: () => void;
  onMarkHidden: () => void;
  onToggleHit: () => void;
  onDeleteKey: () => void;
  onJumpKey: (dir: -1 | 1) => void;
  onSeek: (f: number) => void;
}

/** the shot that the picture shows is at most this old (seconds) */
const SHOWN_S = 3;

export function ShuttlePanel({ project, update, frame, n, derived, find, marks, ...a }: Props) {
  const [range, setRange] = useState<'inout' | 'next10' | 'all'>(project.inF !== null || project.outF !== null ? 'inout' : 'next10');
  const [fast, setFast] = useState(false);
  const key = project.shuttle.find((k) => k.f === frame);
  const sp = derived.shuttle.speed[frame];
  const [startF, endF] =
    range === 'inout'
      ? [project.inF ?? 0, project.outF ?? n - 1]
      : range === 'next10'
        ? [frame, Math.min(n - 1, frame + Math.round(project.fps * 10))]
        : [0, n - 1];
  const foundHits = project.shuttle.filter((k) => k.found).length;
  const foundEnds = project.points.filter((o) => o.auto).length;
  const shots = derived.shuttle.shotList;
  const shot = shots.findLast((q) => q.f <= frame && frame - q.f < SHOWN_S * project.fps);
  const shotKey = shot && project.shuttle.find((k) => k.f === shot.f);
  const prevShot = shots.findLast((q) => q.f < frame);
  const nextShot = shots.find((q) => q.f > frame);
  // what the user chose stays: the shot now counts as their own
  const setShot = (patch: Partial<Key>) =>
    update((p) => ({ ...p, shuttle: p.shuttle.map((k) => (k.f === shot?.f ? { ...k, ...patch, auto: undefined, found: undefined } : k)) }));
  const autoHere = project.shuttle.filter((k) => k.auto && k.f >= startF && k.f <= endF).length;
  return (
    <div className="panel">
      <h3>{t('sf.title')}</h3>
      <p className="muted">{t('sf.intro')}</p>
      <div className="grid2">
        <label>
          {t('range')}
          <select value={range} disabled={find.running} onChange={(e) => setRange(e.target.value as typeof range)} data-testid="find-range">
            <option value="inout">{t('range.inout')}</option>
            <option value="next10">{t('range.next10')}</option>
            <option value="all">{t('range.all')}</option>
          </select>
        </label>
        <label>
          {t('sf.speed')}
          <select value={fast ? 'fast' : 'fine'} disabled={find.running} onChange={(e) => setFast(e.target.value === 'fast')} data-testid="find-speed">
            <option value="fine">{t('sf.fine')}</option>
            <option value="fast">{t('sf.fast')}</option>
          </select>
        </label>
      </div>
      {find.running ? (
        <>
          <progress value={find.done} max={Math.max(1, find.total)} />
          <div className="row">
            <span className="muted">{find.message && t(...find.message)}</span>
            <button onClick={a.onCancelFind}>{t('stop')}</button>
          </div>
        </>
      ) : (
        <>
          <button className="primary" disabled={a.blocked || endF <= startF} onClick={() => a.onFind({ startF, endF, fast })} data-testid="run-find">
            {t('sf.run')}
          </button>
          {find.message && (
            <p className="muted" data-testid="find-msg">
              {t(...find.message)}
            </p>
          )}
          {autoHere > 0 && (
            <button
              onClick={() => update((p) => ({ ...p, shuttle: p.shuttle.filter((k) => !k.auto || k.f < startF || k.f > endF) }))}
              data-testid="clear-auto"
            >
              {t('sf.clear', { n: autoHere })}
            </button>
          )}
        </>
      )}

      <h3>{t('ra.title')}</h3>
      <p className="muted">{t('ra.intro')}</p>
      <button disabled={marks.running || find.running || !project.shuttle.length} onClick={a.onMarks} data-testid="run-marks">
        {t('ra.run')}
      </button>
      {marks.message && (
        <p className="muted" data-testid="marks-msg">
          {t(...marks.message)}
        </p>
      )}
      {foundHits + foundEnds > 0 && (
        <button disabled={marks.running} onClick={() => update(clearRallyMarks)} data-testid="clear-marks">
          {t('ra.clear', { h: foundHits, e: foundEnds })}
        </button>
      )}

      {shots.length > 0 && (
        <>
          <h3>{t('st.title')}</h3>
          <p className="muted">{t('st.intro')}</p>
          <div className="row wrap">
            <button disabled={!prevShot} onClick={() => prevShot && a.onSeek(prevShot.f)} data-testid="prev-shot">
              {t('st.prev')}
            </button>
            <button disabled={!nextShot} onClick={() => nextShot && a.onSeek(nextShot.f)} data-testid="next-shot">
              {t('st.next')}
            </button>
            <b data-testid="shot-info">
              {shot ? `F${shot.f}${shot.speed > 0 ? ` · ${Math.round(shot.speed)} km/h` : ''}` : t('st.none')}
            </b>
          </div>
          {shot && shotKey && (
            <div className="grid2">
              <label>
                {t('st.type')}
                <select value={shotKey.shot ?? ''} onChange={(e) => setShot({ shot: (e.target.value || undefined) as ShotType | undefined })} data-testid="shot-type">
                  <option value="">{shotKey.shot ? t('st.auto') : t('st.autoIs', { x: shot.type ? t(`shot.${shot.type}`) : '?' })}</option>
                  {SHOT_TYPES.map((k) => (
                    <option key={k} value={k}>
                      {t(`shot.${k}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('st.by')}
                <select value={shotKey.by ?? ''} onChange={(e) => setShot({ by: e.target.value ? Number(e.target.value) : undefined })} data-testid="shot-by">
                  <option value="">{shotKey.by !== undefined ? t('st.auto') : t('st.autoIs', { x: project.players[shot.player]?.label ?? '?' })}</option>
                  {project.players.slice(0, project.numPlayers).map((pl, i) => (
                    <option key={i} value={i}>
                      {pl.label} {pl.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </>
      )}

      <h3>{t('sh.title')}</h3>
      <p className="muted">{t('sh.intro')}</p>
      <div className="grid2">
        <label>
          {t('sh.step')}
          <input
            type="number"
            min={1}
            max={30}
            value={project.shuttleStep}
            onChange={(e) => update((p) => ({ ...p, shuttleStep: Math.max(1, Number(e.target.value)) }))}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={project.shuttleAutoAdvance}
            onChange={(e) => update((p) => ({ ...p, shuttleAutoAdvance: e.target.checked }))}
          />
          {t('sh.auto')}
        </label>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={project.shuttleMargin}
          onChange={(e) => update((p) => ({ ...p, shuttleMargin: e.target.checked }))}
          data-testid="shuttle-margin"
        />
        {t('sh.margin')}
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={project.shuttlePredict}
          onChange={(e) => update((p) => ({ ...p, shuttlePredict: e.target.checked }))}
        />
        {t('sh.predict')}
      </label>
      <p className="hint">{t('sh.high')}</p>
      <label>
        {t('sh.smooth', { n: project.shuttleSmooth })}
        <input type="range" min={0} max={6} value={project.shuttleSmooth} onChange={(e) => update((p) => ({ ...p, shuttleSmooth: Number(e.target.value) }))} />
      </label>
      <div className="row wrap">
        <button onClick={() => a.onJumpKey(-1)}>{t('sh.prevKey')}</button>
        <button onClick={() => a.onJumpKey(1)}>{t('sh.nextKey')}</button>
        <button onClick={a.onToggleHit} title="H">
          {t(key?.hit ? 'sh.unmark' : 'sh.mark')}
        </button>
        <button onClick={a.onMarkHidden} title="X">
          {t('sh.hidden')}
        </button>
        <button onClick={a.onDeleteKey} title="Del">
          {t('sh.delete')}
        </button>
      </div>
      <p className="hint">{t('sh.hint')}</p>
      <label>
        {t('sh.counting')}
        <select value={project.shotMode} onChange={(e) => update((p) => ({ ...p, shotMode: e.target.value as Project['shotMode'] }))}>
          <option value="auto">{t('sh.countAuto')}</option>
          <option value="manual">{t('sh.countManual')}</option>
        </select>
      </label>
      <div className="stats">
        <div>
          <span>{t('sh.keys')}</span>
          <b>{project.shuttle.length}</b>
        </div>
        <div>
          <span>{t('sh.kmh')}</span>
          <b>{Number.isFinite(sp) ? `${Math.round(sp)}` : '—'}</b>
        </div>
        <div>
          <span>{t('sh.state')}</span>
          <b data-testid="shuttle-state">
            {derived.shuttle.predicted[frame]
              ? t('sh.pred')
              : derived.shuttle.unseen[frame]
                ? t('sh.off')
                : Number.isNaN(derived.shuttle.img[2 * frame])
                  ? '—'
                  : t('sh.seen')}
          </b>
        </div>
        <div>
          <span>{t('sh.shots')}</span>
          <b data-testid="shot-count">{derived.shuttle.shots[frame] ?? 0}</b>
        </div>
      </div>
      <p className="muted small">{t('sh.speedNote')}</p>
      <button
        onClick={() => {
          if (confirm(t('sh.clearAsk'))) update((p) => ({ ...p, shuttle: [] }));
        }}
      >
        {t('sh.clearAll')}
      </button>
    </div>
  );
}
