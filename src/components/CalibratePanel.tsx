import type { PresetId, Project, Pt } from '../types';
import { COURT_L, COURT_W, NET_Y, PRESETS, POINT_NAMES, courtLines } from '../calibration/court';
import { canMoveCourtPt, type CameraMove, type Court } from '../calibration/moves';
import { clock } from '../calibration/scan';
import { t, type Msg } from '../i18n';

/** The search for camera moves. */
export interface CamState {
  running: boolean;
  percent: number;
  /** the user wants a new search although there is a result */
  again: boolean;
  /** why there is no result; the search then doesn't start by itself any more */
  message: Msg | null;
}

interface Props {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  court: Court;
  frame: number;
  hoverCourt: Pt | null;
  cam: CamState;
  /** the search is running or will start in a moment */
  camDue: boolean;
  /** the moves that the user should know about */
  moves: CameraMove[];
  onCamStop: () => void;
  onCamAgain: () => void;
  /** give up the correction by hand in the place that is shown */
  onCamReset: () => void;
  onSeek: (f: number) => void;
}

const SW = 280;
const SH = SW * (COURT_W / COURT_L);
const map = (p: Pt) => ({ x: 6 + (p.y / COURT_L) * (SW - 12), y: 6 + (p.x / COURT_W) * (SH - 12) });

export function CalibratePanel({ hoverCourt, ...props }: Props) {
  const { project, update, court } = props;
  const preset = PRESETS[project.preset];
  const next = project.calibPts.length;
  const [nextBefore, nextAfter] = t('cal.next', { n: next }).split('{p}');
  return (
    <div className="panel">
      <h3>{t('cal.title')}</h3>
      <p className="muted">{t('cal.intro')}</p>
      <p className="muted">{t('cal.zoom')}</p>
      <label>
        {t('cal.points')}
        <select
          value={project.preset}
          onChange={(e) => update((p) => ({ ...p, preset: e.target.value as PresetId }))}
          data-testid="cal-preset"
        >
          {(Object.keys(PRESETS) as PresetId[]).map((id) => (
            <option key={id} value={id}>
              {t(`preset.${id}`)}
            </option>
          ))}
        </select>
      </label>
      <p className="hint">{t(`preset.${project.preset}.hint`)}</p>
      <svg width={SW} height={SH + 2} className="court-svg">
        <rect x={6} y={6} width={SW - 12} height={SH - 12} fill="rgba(0,229,255,0.05)" />
        {courtLines().map(([a, b], i) => {
          const pa = map(a);
          const pb = map(b);
          return <line key={i} x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} stroke="#39ff14" strokeOpacity={0.5} />;
        })}
        <line {...lineProps(map({ x: 0, y: NET_Y }), map({ x: COURT_W, y: NET_Y }))} stroke="#fff" strokeWidth={2} />
        {preset.pts.map((pt, i) => {
          const q = map(pt);
          const done = i < next;
          const isNext = i === next;
          return (
            <g key={i}>
              <circle cx={q.x} cy={q.y} r={isNext ? 8 : 6} fill={done ? '#00e5ff' : isNext ? '#ff3df2' : '#0b1a1d'} stroke="#00e5ff" />
              <text x={q.x + (q.x > SW / 2 ? -18 : 10)} y={q.y + (q.y > SH / 2 ? -6 : 14)} fill="#e8fff0" fontSize={12} fontWeight={700}>
                {POINT_NAMES[i]}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="status-line">
        {next < 4 ? (
          <>
            {nextBefore}
            <b className="accent-m">{POINT_NAMES[next]}</b>
            {nextAfter}
          </>
        ) : court.base ? (
          <span className="ok">{t('cal.ready')}</span>
        ) : (
          <span className="bad">{t('cal.bad')}</span>
        )}
      </div>
      <div className="row">
        <button disabled={!next} onClick={() => update((p) => ({ ...p, calibPts: p.calibPts.slice(0, -1), courtFixes: [] }))} data-testid="cal-undo">
          {t('cal.undo')}
        </button>
        <button disabled={!next} onClick={() => update((p) => ({ ...p, calibPts: [], courtFixes: [] }))} data-testid="cal-reset">
          {t('cal.reset')}
        </button>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={project.hud.courtLines}
          onChange={(e) => update((p) => ({ ...p, hud: { ...p.hud, courtLines: e.target.checked } }))}
        />
        {t('cal.keepLines')}
      </label>
      <div className="readout" data-testid="court-readout">
        {t('cal.cursor')}{' '}
        {hoverCourt && Number.isFinite(hoverCourt.x)
          ? `x ${hoverCourt.x.toFixed(2)} m, y ${hoverCourt.y.toFixed(2)} m`
          : court.base
            ? '—'
            : t('cal.none')}
      </div>

      <h3>{t('cam.title')}</h3>
      <label className="check">
        <input
          type="checkbox"
          checked={project.cameraAuto}
          onChange={(e) => update((p) => ({ ...p, cameraAuto: e.target.checked }))}
          data-testid="cam-auto"
        />
        {t('cam.auto')}
      </label>
      {project.cameraAuto && <CameraStatus {...props} />}
    </div>
  );
}

/** more buttons than this don't help anybody */
const MAX_JUMPS = 8;

function CameraStatus({ project, court, frame, cam, camDue, moves, ...on }: Omit<Props, 'hoverCourt'>) {
  const { camera, fps } = project;
  const needsUser = (m: CameraMove) => m.lost && !court.fixedAt(m.f);
  const followed = moves.filter((m) => !needsUser(m));
  const lost = moves.find(needsUser);
  const [lostBefore, lostAfter] = t('cam.lost').split('{t}');
  const jump = (m: CameraMove, id: string) => (
    <button key={m.f} onClick={() => on.onSeek(m.f)} data-testid={id}>
      {clock(m.f, fps)}
    </button>
  );
  return (
    <>
      <div className="status-line cam" data-testid="cam-status">
        {camDue ? (
          <div className="row">
            <span className="muted">{t('cam.running', { p: cam.percent })}</span>
            <button onClick={on.onCamStop} data-testid="cam-stop">
              {t('cam.stop')}
            </button>
          </div>
        ) : (
          <>
            {cam.message && <p className="bad">{t(...cam.message)}</p>}
            {!cam.message && !(camera && court.base) && <p className="muted">{t('cam.need')}</p>}
            {camera && court.base && !moves.length && <p className="ok">{t('cam.still')}</p>}
            {followed.length > 0 && (
              <>
                <p className="ok">{t('cam.moved', { n: followed.length })}</p>
                <div className="row wrap">
                  {followed.slice(0, MAX_JUMPS).map((m, i) => jump(m, `cam-jump-${i}`))}
                  {followed.length > MAX_JUMPS && '…'}
                </div>
              </>
            )}
            {lost && (
              <p className="bad">
                {lostBefore}
                {jump(lost, 'cam-lost')}
                {lostAfter}
              </p>
            )}
          </>
        )}
      </div>
      {moves.length > 0 && <p className="muted">{t('cam.fix')}</p>}
      {!canMoveCourtPt(project, court, frame) && (
        <p className="hint" data-testid="cam-moving">
          {t('cam.moving')}
        </p>
      )}
      {court.fixedAt(frame) && (
        <div className="row">
          <span className="hint">{t('cam.own')}</span>
          <button onClick={on.onCamReset} data-testid="cam-reset">
            {t('cam.reset')}
          </button>
        </div>
      )}
      {!camDue && (camera || cam.message) && (
        <button disabled={!court.base} onClick={on.onCamAgain} data-testid="cam-again">
          {t('cam.again')}
        </button>
      )}
    </>
  );
}

function lineProps(a: Pt, b: Pt) {
  return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
}
