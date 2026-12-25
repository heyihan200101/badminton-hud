import type { Project } from '../types';
import type { Derived } from '../analysis/derive';
import { teamsAt } from '../analysis/hp';
import { timecode } from '../hud/stats';
import { t } from '../i18n';

interface Props {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  frame: number;
  derived: Derived;
  onSeek: (f: number) => void;
}

/** Automatic HP: how much running and lost points cost, and who lost each rally. */
export function HpSettings({ project, update, frame, derived, onSeek }: Props) {
  const { hp } = project;
  const set = (patch: Partial<Project['hp']>) => update((p) => ({ ...p, hp: { ...p.hp, ...patch } }));
  const active = derived.players.slice(0, project.numPlayers);
  const teamName = (ids: number[]) => ids.map((i) => `${project.players[i].label} ${project.players[i].name}`).join(' + ');
  const setPoint = (f: number, losers: number[]) =>
    update((p) => ({ ...p, points: [...p.points.filter((o) => o.f !== f), { f, losers }] }));
  const clearPoint = (f: number) => update((p) => ({ ...p, points: p.points.filter((o) => o.f !== f) }));

  return (
    <>
      <label className="check">
        <input type="checkbox" checked={hp.auto} onChange={(e) => set({ auto: e.target.checked })} data-testid="hp-auto" />
        {t('hp.auto')}
      </label>
      {hp.auto && (
        <>
          <label>
            {t('hp.perPoint', { n: hp.perPoint })}
            <input type="range" min={0} max={50} value={hp.perPoint} onChange={(e) => set({ perPoint: Number(e.target.value) })} />
          </label>
          <label>
            {t('hp.perMeter', { n: hp.perMeter.toFixed(1) })}
            <input type="range" min={0} max={3} step={0.1} value={hp.perMeter} onChange={(e) => set({ perMeter: Number(e.target.value) })} />
          </label>
          <span>{t('hp.who')}</span>
          {derived.rallyEnds.length === 0 && (
            <p className="muted small">{t('hp.noEnd')}</p>
          )}
          {derived.rallyEnds.map((e) => {
            const teams = teamsAt(active, e.f);
            const cur = teams.findIndex((ids) => ids.join() === e.losers.join());
            return (
              <div className="row" key={e.f} data-testid="rally-end">
                <button onClick={() => onSeek(e.f)} title={t('hp.goto')}>
                  {timecode(e.f, project.fps)}
                </button>
                <select
                  value={e.losers.length ? (cur >= 0 ? cur : 'other') : 'none'}
                  onChange={(ev) => setPoint(e.f, ev.target.value === 'none' ? [] : teams[Number(ev.target.value)])}
                >
                  <option value="none">{t(e.source === 'manual' ? 'hp.nobody' : 'hp.choose')}</option>
                  {cur < 0 && e.losers.length > 0 && (
                    <option value="other" disabled>
                      {teamName(e.losers)}
                    </option>
                  )}
                  {teams.map((ids, i) => (
                    <option key={i} value={i}>
                      {teamName(ids)}
                    </option>
                  ))}
                </select>
                <button disabled={e.source === 'auto'} onClick={() => clearPoint(e.f)} title={t(e.source === 'found' ? 'hp.removeFound' : 'hp.remove')}>
                  ✕
                </button>
              </div>
            );
          })}
          <span>{t('hp.add')}</span>
          <div className="row wrap">
            {teamsAt(active, frame).map((ids, i) => (
              <button key={i} onClick={() => setPoint(frame, ids)}>
                {teamName(ids)}
              </button>
            ))}
          </div>
          <p className="muted small">{t('hp.note')}</p>
        </>
      )}
    </>
  );
}
