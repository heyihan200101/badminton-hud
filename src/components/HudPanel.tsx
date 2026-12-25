import type { Corner, HudSettings, Project } from '../types';
import type { Derived } from '../analysis/derive';
import { HpSettings } from './HpSettings';
import { t } from '../i18n';

interface Props {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  frame: number;
  derived: Derived;
  onSeek: (f: number) => void;
}

const TOGGLES = [
  'header',
  'rings',
  'healthBars',
  'labels',
  'distance',
  'speed',
  'shots',
  'shotTags',
  'shuttleTrail',
  'minimap',
  'courtLines',
] as const satisfies (keyof HudSettings)[];

export function HudPanel({ project, update, frame, derived, onSeek }: Props) {
  const set = (patch: Partial<HudSettings>) => update((p) => ({ ...p, hud: { ...p.hud, ...patch } }));
  return (
    <div className="panel">
      <h3>{t('hud.title')}</h3>
      {TOGGLES.map((k) => (
        <label key={k} className="check">
          <input type="checkbox" checked={!!project.hud[k]} onChange={(e) => set({ [k]: e.target.checked })} />
          {t(`hud.${k}`)}
        </label>
      ))}
      <label>
        {t('hud.scale', { n: project.hud.scale.toFixed(2) })}
        <input type="range" min={0.6} max={1.6} step={0.05} value={project.hud.scale} onChange={(e) => set({ scale: Number(e.target.value) })} />
      </label>
      <label>
        {t('hud.corner')}
        <select value={project.hud.minimapCorner} onChange={(e) => set({ minimapCorner: e.target.value as Corner })}>
          <option value="br">{t('hud.br')}</option>
          <option value="tr">{t('hud.tr')}</option>
          <option value="bl">{t('hud.bl')}</option>
        </select>
      </label>
      <h3>{t('hud.healthBars')}</h3>
      <HpSettings project={project} update={update} frame={frame} derived={derived} onSeek={onSeek} />
      <span>{project.hp.auto ? t('hud.hpStart') : 'HP'}</span>
      {project.players.slice(0, project.numPlayers).map((pl, i) => (
        <label key={i}>
          <span style={{ color: pl.color }}>{pl.label}</span> {pl.name}: {pl.health}
          <input
            type="range"
            min={0}
            max={100}
            value={pl.health}
            onChange={(e) =>
              update((p) => ({ ...p, players: p.players.map((x, j) => (j === i ? { ...x, health: Number(e.target.value) } : x)) }))
            }
          />
        </label>
      ))}
    </div>
  );
}
