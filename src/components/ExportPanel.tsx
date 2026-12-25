import { useEffect, useState } from 'react';
import type { Project } from '../types';
import { pickMime } from '../export/recorder';
import { canMp4 } from '../export/video';
import { t, type Msg } from '../i18n';

export type ExportFormat = 'mp4' | 'webm';

export interface ExportState {
  running: boolean;
  progress: number;
  url: string | null;
  size: number;
  /** format of the finished file at url */
  format: ExportFormat;
  error: Msg | null;
}

interface Props {
  project: Project;
  n: number;
  fileName: string;
  state: ExportState;
  /** another job is using the graphics card */
  blocked: boolean;
  onExport: (o: { startF: number; endF: number; audio: boolean; bitrate: number; format: ExportFormat }) => void;
  onCancel: () => void;
}

export function ExportPanel({ project, n, fileName, state, blocked, onExport, onCancel }: Props) {
  const [range, setRange] = useState<'all' | 'inout'>(project.inF !== null || project.outF !== null ? 'inout' : 'all');
  const [audio, setAudio] = useState(true);
  const [mbps, setMbps] = useState(8);
  const [mp4, setMp4] = useState(true);
  const [wanted, setFormat] = useState<ExportFormat>('mp4');
  useEffect(() => void canMp4().then(setMp4), []);
  const format = mp4 ? wanted : 'webm';
  const outName = `${fileName.replace(/\.[^.]+$/, '')}_hud.${state.format}`;
  const startF = range === 'inout' ? (project.inF ?? 0) : 0;
  const endF = range === 'inout' ? (project.outF ?? n - 1) : n - 1;
  const secs = (endF - startF + 1) / project.fps;
  return (
    <div className="panel">
      <h3>{t('ex.title')}</h3>
      <p className="muted">{t(format === 'mp4' ? 'ex.intro' : 'ex.introWebm')}</p>
      <label>
        {t('range')}
        <select value={range} onChange={(e) => setRange(e.target.value as 'all' | 'inout')}>
          <option value="all">{t('range.all')}</option>
          <option value="inout">{t('ex.inout')}</option>
        </select>
      </label>
      <label>
        {t('ex.format')}
        <select value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)} data-testid="export-format">
          <option value="mp4" disabled={!mp4}>
            {t(mp4 ? 'ex.mp4Yes' : 'ex.mp4No')}
          </option>
          <option value="webm">WebM</option>
        </select>
      </label>
      <p className="muted small">
        {t('ex.frames', { a: startF, b: endF, s: secs.toFixed(1), mime: format === 'mp4' ? 'H.264 + AAC' : pickMime() })}
      </p>
      <label className="check">
        <input type="checkbox" checked={audio} onChange={(e) => setAudio(e.target.checked)} /> {t('ex.audio')}
      </label>
      <label>
        {t('ex.bitrate', { n: mbps })}
        <input type="range" min={2} max={20} value={mbps} onChange={(e) => setMbps(Number(e.target.value))} />
      </label>
      {state.running ? (
        <>
          <progress value={state.progress} max={1} />
          <div className="row">
            <span className="muted">{Math.round(state.progress * 100)}%</span>
            <button onClick={onCancel}>{t('stop')}</button>
          </div>
        </>
      ) : (
        <button className="primary" disabled={blocked} onClick={() => onExport({ startF, endF, audio, bitrate: mbps * 1e6, format })} data-testid="export-btn">
          {t('ex.go', { f: format.toUpperCase() })}
        </button>
      )}
      {state.error && <p className="bad">{t(...state.error)}</p>}
      {state.url && !state.running && (
        <p>
          <a className="download" href={state.url} download={outName} data-testid="download-link">
            {t('ex.download', { name: outName, mb: (state.size / 1e6).toFixed(1) })}
          </a>
        </p>
      )}
    </div>
  );
}
