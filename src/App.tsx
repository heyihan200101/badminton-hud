import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Detection, Mode, Project, Pt } from './types';
import { toCourt } from './calibration/calib';
import { addCourtPt, canMoveCourtPt, courtOf, moveCourtPt, resetPlace } from './calibration/moves';
import { scanCamera } from './calibration/scan';
import { derive, type Derived } from './analysis/derive';
import { samplePlayer } from './analysis/interp';
import { applyRallyMarks, dropPasses, findRallyMarks } from './analysis/rally';
import {
  defaultProject,
  endShuttlePath,
  loadStored,
  mergeFoundKeys,
  mergeProject,
  removeKeyAt,
  rescaleFps,
  saveStored,
  storageKey,
  placePlayerKey,
  placeShuttleKey,
  swapPlayers,
  upsertKey,
} from './data/project';
import { NO_PAD, marginPad, renderScene, type Pad } from './editor/scene';
import type { EditorState } from './editor/overlays';
import { FIT, MAX_ZOOM, clampView, zoomAt, type View } from './editor/view';
import { frameCount, frameOf, isRecovering, probeFps, seekToFrame } from './video/frames';
import { runTracking, type TrackOptions } from './tracking/run';
import { breathe, findShuttle, type ShuttleOptions } from './tracking/shuttle';
import { recordWebm } from './export/recorder';
import { exportMp4 } from './export/video';
import { Timeline } from './components/Timeline';
import { CalibratePanel, type CamState } from './components/CalibratePanel';
import { FpsInput } from './components/FpsInput';
import { PlayersPanel, type PlayerTool, type TrackState } from './components/PlayersPanel';
import { ShuttlePanel } from './components/ShuttlePanel';
import { HudPanel } from './components/HudPanel';
import { ExportPanel, type ExportFormat, type ExportState } from './components/ExportPanel';
import { timecode } from './hud/stats';
import { MissingFileError } from './tracking/errors';
import { abortable } from './tracking/job';
import { LANGS, setLang, t, useLang, type Msg } from './i18n';

const TABS: Mode[] = ['calibrate', 'players', 'shuttle', 'hud', 'export'];

const CAM_IDLE: CamState = { running: false, percent: 0, again: false, message: null };
/** the search for camera moves starts when the court points were left alone for this long */
const CAM_DELAY_MS = 1500;

function fmtEta(sec: number) {
  if (!Number.isFinite(sec)) return '…';
  const m = Math.floor(sec / 60);
  return m ? `${m}m ${Math.round(sec % 60)}s` : `${Math.round(sec)}s`;
}

/** Readable text for anything thrown (WASM code can throw numbers, strings or plain objects). */
function errText(err: unknown): string {
  let s: string;
  if (err instanceof Error) s = err.message || err.name;
  else if (typeof err === 'string') s = err;
  else {
    try {
      s = JSON.stringify(err) ?? String(err);
    } catch {
      s = String(err);
    }
  }
  return s.replace(/[.。]+$/, '');
}

export default function App() {
  const lang = useLang();
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [project, setProject] = useState<Project>(defaultProject);
  const [mode, setMode] = useState<Mode>('calibrate');
  const [selected, setSelected] = useState(0);
  const [tool, setTool] = useState<PlayerTool>('place');
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [hoverCourt, setHoverCourt] = useState<Pt | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [rawView, setView] = useState<View>(FIT);
  const [detections, setDetections] = useState<Detection[] | null>(null);
  const [track, setTrack] = useState<TrackState>({ running: false, done: 0, total: 0, message: null });
  const [exp, setExp] = useState<ExportState>({ running: false, progress: 0, url: null, size: 0, format: 'mp4', error: null });
  const [fpsNote, setFpsNote] = useState<Msg | null>(null);
  const [find, setFind] = useState<TrackState>({ running: false, done: 0, total: 0, message: null });
  const [marks, setMarks] = useState<{ running: boolean; message: Msg | null }>({ running: false, message: null });
  const [cam, setCam] = useState<CamState>(CAM_IDLE);
  const trackAbort = useRef<AbortController | null>(null);
  const findAbort = useRef<AbortController | null>(null);
  const exportAbort = useRef<AbortController | null>(null);
  const camAbort = useRef<AbortController | null>(null);
  /** the running search for camera moves; never rejects */
  const camJob = useRef<Promise<void> | null>(null);
  const lsKey = useRef<string | null>(null);
  /** the picture that tracking has just worked on; shown instead of the player's */
  const trackPicture = useRef<HTMLCanvasElement | null>(null);
  const [vsize, setVsize] = useState({ w: 1280, h: 720 });
  const exportCanvasRef = useRef<HTMLCanvasElement | null>(null);
  /** from the grabbed calibration point to the pointer, so grabbing it slightly off-centre doesn't move it */
  const grab = useRef<Pt>({ x: 0, y: 0 });
  /** pointer pressed on the zoomed picture: becomes a click, or moves the picture once it is dragged */
  const press = useRef<{ x: number; y: number; from: View; at: Pt; shift: boolean; moved: boolean } | null>(null);

  /** a job needs the video on screen (finding the shuttle doesn't: it opens its own copy) */
  const busy = exp.running || track.running;
  const n = frameCount(duration, project.fps);
  const { preset, calibPts, calibF, camera, cameraAuto, courtFixes, fps } = project;
  const court = useMemo(
    () => courtOf({ preset, calibPts, calibF, camera, cameraAuto, courtFixes, fps }, vsize.w),
    [preset, calibPts, calibF, camera, cameraAuto, courtFixes, fps, vsize.w],
  );
  const calib = court.at(frame);
  // not when somebody only stood in front of the camera for a while
  const moves = useMemo(() => court.moves.filter((m, i, all) => !m.back && !(m.lost && all[i + 1]?.back)), [court]);
  const derived: Derived = useMemo(() => derive(project, n, court, vsize, dragIndex !== null), [project, n, court, vsize, dragIndex]);
  /** the search for camera moves is running, or will start by itself */
  const camDue = cameraAuto && !!court.base && !!duration && !cam.message && (cam.again || !camera);

  // refs mirrored for the render loop (which runs outside React)
  const frameRef = useRef(0);
  // editor-only click area around the video in shuttle mode
  const pad: Pad =
    mode === 'shuttle' && project.shuttleMargin && !exp.running && duration ? marginPad(vsize.w, vsize.h) : NO_PAD;
  const view = clampView(rawView, pad, vsize);
  const stateRef = useRef({
    url,
    file,
    n,
    project,
    derived,
    court,
    camDue,
    editor: null as Omit<EditorState, 'pts'> | null,
    exporting: false,
    pad: NO_PAD,
    view: FIT,
  });
  // runs before the redraw effect below, so draw() always sees the latest state
  useLayoutEffect(() => {
    stateRef.current = {
      url,
      file,
      n,
      project,
      derived,
      court,
      camDue,
      editor: { mode, selected, detections, dragIndex },
      exporting: exp.running,
      pad,
      view,
    };
  });

  const draw = useCallback(() => {
    const v = videoRef.current;
    const c = canvasRef.current;
    if (!v || !c || !c.width) return;
    const st = stateRef.current;
    const W = v.videoWidth + st.pad.l + st.pad.r;
    const H = v.videoHeight + st.pad.t + st.pad.b;
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const ctx = c.getContext('2d')!;
    const { z, x, y } = st.view;
    ctx.setTransform(z, 0, 0, z, -(x + st.pad.l) * z, -(y + st.pad.t) * z);
    const f = frameRef.current;
    const at = st.court.at(f);
    const ui = st.exporting || !st.editor ? null : { ...st.editor, pts: st.court.ptsAt(f) };
    renderScene(ctx, trackPicture.current ?? v, f, st.project, st.derived, at, ui, st.pad, z);
    // export renders into its own video-sized canvas (never includes the editor margin or markers)
    const ec = exportCanvasRef.current;
    if (st.exporting && ec) renderScene(ec.getContext('2d')!, v, f, st.project, st.derived, at, null);
  }, []);

  // redraw whenever anything that affects the picture changes
  useEffect(() => {
    draw();
  }, [draw, project, derived, court, mode, selected, detections, dragIndex, exp.running, lang, pad.t, view.z, view.x, view.y]);

  // ---- video wiring
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    let handle = 0;
    const onFrame = (_: number, meta: VideoFrameCallbackMetadata) => {
      frameRef.current = frameOf(meta.mediaTime, stateRef.current.project.fps);
      draw();
      setFrame(frameRef.current);
      if (!v.paused) handle = v.requestVideoFrameCallback(onFrame);
    };
    const onPlay = () => {
      setPlaying(true);
      handle = v.requestVideoFrameCallback(onFrame);
    };
    const onPause = () => setPlaying(false);
    const onSeeked = () => {
      frameRef.current = frameOf(v.currentTime, stateRef.current.project.fps);
      draw();
      setFrame(frameRef.current);
    };
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('loadeddata', onSeeked);
    return () => {
      v.cancelVideoFrameCallback(handle);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('loadeddata', onSeeked);
    };
  }, [draw]);

  const openFile = (f: File) => {
    // later: the players of the old video may still be reading
    if (url) setTimeout(() => URL.revokeObjectURL(url), 10000);
    for (const job of [camAbort, trackAbort, findAbort, exportAbort]) job.current?.abort();
    setCam(CAM_IDLE);
    setDuration(0);
    setFile(f);
    setUrl(URL.createObjectURL(f));
    lsKey.current = storageKey(f);
    const stored = loadStored(lsKey.current);
    setProject(stored ?? defaultProject());
    setFpsNote(stored ? ['fps.restored'] : null);
    setFrame(0);
    setView(FIT);
    frameRef.current = 0;
  };

  const onLoadedMeta = async () => {
    const v = videoRef.current!;
    if (isRecovering(v)) return;
    const c = canvasRef.current!;
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    setVsize({ w: v.videoWidth, h: v.videoHeight });
    setDuration(v.duration);
    const stored = lsKey.current ? loadStored(lsKey.current) : null;
    if (!stored) {
      const fps = await probeFps(v);
      if (fps) {
        setProject((p) => ({ ...p, fps }));
        setFpsNote(['fps.detected', { fps }]);
      } else setFpsNote(['fps.unknown']);
    }
    await seekToFrame(v, 0, stateRef.current.project.fps).catch(console.error);
    draw();
  };

  // autosave per video file
  useEffect(() => {
    if (!lsKey.current) return;
    const timer = setTimeout(() => saveStored(lsKey.current!, project), 400);
    return () => clearTimeout(timer);
  }, [project]);

  const update = useCallback((fn: (p: Project) => Project) => setProject((p) => fn(p)), []);

  const seek = useCallback(
    (f: number) => {
      const v = videoRef.current;
      if (!v || !duration) return;
      v.pause();
      const ff = Math.max(0, Math.min(n - 1, f));
      frameRef.current = ff;
      setFrame(ff);
      seekToFrame(v, ff, project.fps).catch(console.error);
    },
    [duration, n, project.fps],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !duration) return;
    if (v.paused) void v.play();
    else v.pause();
  }, [duration]);

  // ---- camera moves
  const scanVideo = async () => {
    const { url: src, file: f, project: p, court: c0, n: frames } = stateRef.current;
    const abort = new AbortController();
    camAbort.current = abort;
    setCam((c) => ({ ...c, running: true, percent: 0 }));
    const onProgress = (done: number, total: number) => {
      const percent = Math.min(99, Math.floor((100 * done) / Math.max(1, total)));
      if (!abort.signal.aborted) setCam((c) => (c.percent === percent ? c : { ...c, percent }));
    };
    // flushSync: whoever waits for the search goes on with the court from stateRef
    try {
      // camDue: there is a video and a valid calibration
      const found = await scanCamera({ src: src!, file: f! }, c0.base!, p, frames, onProgress, abort.signal);
      abort.signal.throwIfAborted();
      flushSync(() => {
        setProject((pr) => ({ ...pr, camera: found }));
        setCam(CAM_IDLE);
      });
    } catch (err) {
      const stopped = abort.signal.aborted;
      if (!stopped) console.error(err);
      flushSync(() => setCam((c) => (stopped ? { ...c, running: false } : { ...CAM_IDLE, message: ['cam.failed', { err: errText(err) }] })));
    }
  };
  /** For jobs that need the court: search for camera moves first if that is still due. */
  const courtReady = async (signal?: AbortSignal) => {
    while (camJob.current || stateRef.current.camDue) {
      camJob.current ??= scanVideo().finally(() => (camJob.current = null));
      await (signal ? abortable(camJob.current, signal) : camJob.current);
    }
  };
  const stopCam = () => {
    camAbort.current?.abort();
    setCam({ ...CAM_IDLE, message: ['cam.stopped'] });
  };

  // starts by itself, but not in the middle of an edit or next to another job that reads the video
  useEffect(() => {
    if (!camDue || cam.running || busy || find.running || dragIndex !== null) return;
    const timer = setTimeout(() => void courtReady(), CAM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [camDue, cam.running, busy, find.running, dragIndex, calibPts, url]);

  // the running search doesn't fit another video, frame rate or reference picture
  useEffect(() => () => camAbort.current?.abort(), [url, fps, calibF, cameraAuto]);

  // ---- editing actions
  const setSelKeys = (fn: (keys: Project['players'][number]['keys']) => Project['players'][number]['keys']) =>
    update((p) => ({ ...p, players: p.players.map((pl, i) => (i === selected ? { ...pl, keys: fn(pl.keys) } : pl)) }));

  const shuttleToggleHit = () =>
    update((p) => {
      const k = p.shuttle.find((s) => s.f === frame && !s.hidden);
      // marking a hit on an automatic key confirms it: finding again must not replace it (nor bring back a removed hit)
      if (k) return { ...p, shuttle: upsertKey(p.shuttle, { ...k, hit: !k.hit, auto: undefined, found: undefined }) };
      const s = derived.shuttle.img;
      if (Number.isNaN(s[2 * frame])) return p;
      return { ...p, shuttle: upsertKey(p.shuttle, { f: frame, x: s[2 * frame], y: s[2 * frame + 1], hit: true }) };
    });
  const shuttleHidden = () => update((p) => ({ ...p, shuttle: endShuttlePath(p.shuttle, frame, p.fps) }));
  const shuttleDelete = () => update((p) => ({ ...p, shuttle: removeKeyAt(p.shuttle, frame) }));
  const jumpKey = (dir: -1 | 1) => {
    const ks = project.shuttle.map((k) => k.f).sort((a, b) => a - b);
    const target = dir > 0 ? ks.find((f) => f > frame) : [...ks].reverse().find((f) => f < frame);
    if (target !== undefined) seek(target);
  };

  /** zoom around a video point (default: the middle of what is shown) */
  const zoomBy = (factor: number, at?: Pt) => {
    const c = canvasRef.current;
    if (!c || !duration) return;
    const mid = { x: view.x + c.width / 2 / view.z, y: view.y + c.height / 2 / view.z };
    setView((v) => clampView(zoomAt(clampView(v, pad, vsize), factor, at ?? mid), pad, vsize));
  };

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const big = e.shiftKey ? 10 : 1;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight' || e.key === '.') seek(frame + big);
      else if (e.key === 'ArrowLeft' || e.key === ',') seek(frame - big);
      else if (e.key === 'i' || e.key === 'I') update((p) => ({ ...p, inF: frame }));
      else if (e.key === 'o' || e.key === 'O') update((p) => ({ ...p, outF: frame }));
      else if (mode === 'shuttle' && (e.key === 'h' || e.key === 'H')) shuttleToggleHit();
      else if (mode === 'shuttle' && (e.key === 'x' || e.key === 'X')) shuttleHidden();
      else if (mode === 'shuttle' && (e.key === 'Delete' || e.key === 'Backspace')) shuttleDelete();
      else if (!e.ctrlKey && !e.metaKey && (e.key === '+' || e.key === '=')) zoomBy(1.5);
      else if (!e.ctrlKey && !e.metaKey && e.key === '-') zoomBy(1 / 1.5);
      else if (!e.ctrlKey && !e.metaKey && e.key === '0') setView(FIT);
      else if (mode === 'players' && /^[1-4]$/.test(e.key) && Number(e.key) <= project.numPlayers) setSelected(Number(e.key) - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---- canvas pointer handling
  const toVideoPt = (e: { clientX: number; clientY: number }): Pt => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    return {
      x: view.x + (((e.clientX - r.left) / r.width) * c.width) / view.z,
      y: view.y + (((e.clientY - r.top) / r.height) * c.height) / view.z,
    };
  };
  /** video px per screen px */
  const scale = () => (canvasRef.current ? canvasRef.current.width / canvasRef.current.getBoundingClientRect().width / view.z : 1);

  // React's onWheel can't stop the page from scrolling / zooming, so listen directly
  useEffect(() => {
    const c = canvasRef.current!;
    const onWheel = (e: WheelEvent) => {
      if (!duration) return;
      e.preventDefault();
      if (press.current || dragIndex !== null) return;
      const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 33 : e.deltaY;
      // trackpad pinches arrive as ctrl + small wheel steps
      zoomBy(Math.exp(-Math.max(-150, Math.min(150, px)) * (e.ctrlKey ? 0.01 : 0.0025)), toVideoPt(e));
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  });

  const onPointerDown = (e: React.PointerEvent) => {
    if (!duration || !e.isPrimary || e.button !== 0) return;
    const p = toVideoPt(e);
    // before the first search is done nobody knows whether the points still fit another frame than theirs
    const known = !camDue || !!camera || frame === calibF;
    if (mode === 'calibrate' && !busy && known && canMoveCourtPt(project, court, frame)) {
      const tol = 14 * scale();
      const pts = court.ptsAt(frame);
      const idx = pts.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < tol);
      if (idx >= 0) {
        // the points belong to this picture
        videoRef.current?.pause();
        const q = pts[idx];
        grab.current = { x: p.x - q.x, y: p.y - q.y };
        setDragIndex(idx);
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        return;
      }
    }
    if (view.z > 1) {
      // could be a click or the start of moving the picture: decided in move / up
      press.current = { x: e.clientX, y: e.clientY, from: view, at: p, shift: e.shiftKey, moved: false };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } else clickAt(p, e.shiftKey);
  };

  const clickAt = (p: Pt, shift: boolean) => {
    if (busy) return;
    if (mode === 'calibrate') {
      videoRef.current?.pause();
      update((pr) => addCourtPt(pr, frame, p, vsize.w));
    } else if (mode === 'players') {
      videoRef.current?.pause();
      if (tool === 'fix') {
        let best = -1;
        let bd = 40 * scale();
        derived.players.slice(0, project.numPlayers).forEach((s, i) => {
          const d = Math.hypot(s.img[2 * frame] - p.x, s.img[2 * frame + 1] - p.y);
          if (d < bd) {
            bd = d;
            best = i;
          }
        });
        if (best >= 0 && best !== selected) update((pr) => swapPlayers(pr, selected, best, frame));
      } else {
        setSelKeys((keys) => placePlayerKey(keys, { f: frame, x: p.x, y: p.y }));
      }
    } else if (mode === 'shuttle') {
      videoRef.current?.pause();
      update((pr) => ({ ...pr, shuttle: placeShuttleKey(pr.shuttle, { f: frame, x: p.x, y: p.y, hit: shift || undefined }, pr.shuttleStep) }));
      if (project.shuttleAutoAdvance) seek(frame + project.shuttleStep);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!duration) return;
    const pr0 = press.current;
    if (pr0) {
      const dx = e.clientX - pr0.x;
      const dy = e.clientY - pr0.y;
      if (!pr0.moved && Math.hypot(dx, dy) < 5) return;
      pr0.moved = true;
      setView(clampView({ ...pr0.from, x: pr0.from.x - dx * scale(), y: pr0.from.y - dy * scale() }, pad, vsize));
      return;
    }
    const p = toVideoPt(e);
    if (calib) setHoverCourt(toCourt(calib, p));
    if (dragIndex !== null && mode === 'calibrate') {
      const q = { x: p.x - grab.current.x, y: p.y - grab.current.y };
      update((pr) => moveCourtPt(pr, frame, dragIndex, q, vsize.w));
    }
  };

  const onPointerUp = () => {
    setDragIndex(null);
    const pr = press.current;
    press.current = null;
    if (pr && !pr.moved) clickAt(pr.at, pr.shift);
  };

  // ---- tracking
  const startTracking = async (o: TrackOptions) => {
    const v = videoRef.current;
    if (!v || !url || !file) return;
    v.pause();
    const abort = new AbortController();
    trackAbort.current = abort;
    const forVideo = lsKey.current;
    setTrack({ running: true, done: 0, total: 0, message: ['cam.wait'] });
    let t0 = performance.now();
    let lastDetector = '';
    try {
      await courtReady(abort.signal);
      setTrack({ running: true, done: 0, total: 0, message: ['tr.loading'] });
      t0 = performance.now();
      const { keys, error } = await runTracking(
        { src: url, file },
        stateRef.current.project,
        stateRef.current.court,
        o,
        (pr) => {
          trackPicture.current = pr.picture;
          frameRef.current = pr.f;
          setFrame(pr.f);
          setDetections(pr.detections);
          lastDetector = pr.detector;
          setTrack({
            running: true,
            done: pr.done,
            total: pr.total,
            message: [
              'tr.progress',
              {
                f: pr.f,
                n: pr.detections.length,
                det: pr.detector,
                s: pr.secPerFrame.toFixed(2),
                eta: fmtEta((pr.total - pr.done) * pr.secPerFrame),
              },
            ],
          });
        },
        (message) => setTrack((s) => ({ ...s, message })),
        abort.signal,
      );
      // these keys don't fit a video that was opened meanwhile
      if (lsKey.current === forVideo) update((p) => ({ ...p, players: p.players.map((pl, i) => ({ ...pl, keys: keys[i] })) }));
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      setTrack({
        running: false,
        done: 0,
        total: 0,
        message: error
          ? ['tr.early', { s: secs, err: errText(error) }]
          : [abort.signal.aborted ? 'tr.stoppedIn' : 'tr.done', { s: secs, det: lastDetector }],
      });
    } catch (err) {
      if (!abort.signal.aborted) console.error(err);
      // switching to the CPU only helps when the GPU itself was the problem
      const tryCpu = o.compute !== 'cpu' && !(err instanceof MissingFileError);
      const message: Msg = abort.signal.aborted ? ['tr.stopped'] : [tryCpu ? 'tr.failedGpu' : 'tr.failed', { err: errText(err) }];
      setTrack({ running: false, done: 0, total: 0, message });
    }
    setDetections(null);
    if (trackPicture.current) {
      trackPicture.current = null;
      if (lsKey.current === forVideo) seek(frameRef.current);
    }
  };

  // ---- shots and rally ends from the shuttle path
  const startMarks = async () => {
    const forVideo = lsKey.current;
    setMarks({ running: true, message: ['cam.wait'] });
    try {
      await courtReady();
      if (lsKey.current !== forVideo) return setMarks({ running: false, message: null });
      setMarks({ running: true, message: ['ra.running'] });
      const { project: p, derived: d, court: c } = stateRef.current;
      let last = performance.now();
      const all = await findRallyMarks(p.shuttle, p, d, c, vsize.w, async () => {
        if (performance.now() - last < 30) return;
        await breathe();
        last = performance.now();
      });
      if (lsKey.current !== forVideo || stateRef.current.project.fps !== p.fps) return setMarks({ running: false, message: null });
      const found = dropPasses(all, p, derive(applyRallyMarks(p, all), d.n, c, vsize));
      update((pr) => applyRallyMarks(pr, found));
      const open = found.ends.filter((e) => !e.losers.length).length;
      setMarks({ running: false, message: found.hits.length ? [open ? 'ra.doneOpen' : 'ra.done', { h: found.hits.length, e: found.ends.length, o: open }] : ['ra.none'] });
    } catch (err) {
      console.error(err);
      setMarks({ running: false, message: ['ra.failed', { err: errText(err) }] });
    }
  };

  // ---- finding the shuttle
  const startFind = async (o: ShuttleOptions) => {
    if (!url || !file) return;
    const abort = new AbortController();
    findAbort.current = abort;
    const forVideo = lsKey.current;
    const { fps } = project;
    const end = (message: Msg) => setFind({ running: false, done: 0, total: 0, message });
    setFind({ running: true, done: 0, total: 0, message: ['cam.wait'] });
    let t0 = performance.now();
    try {
      // the court tells which shuttle is ours, and one job at a time reads the video faster
      await courtReady(abort.signal);
      setFind({ running: true, done: 0, total: 0, message: ['sf.loading'] });
      t0 = performance.now();
      const { keys, lastF, device: dev, error } = await findShuttle(
        { src: url, file },
        fps,
        stateRef.current.court,
        o,
        (pr) =>
          setFind({
            running: true,
            done: pr.done,
            total: pr.total,
            message: pr.sorting === undefined ? ['sf.progress', { f: pr.f, dev: pr.device, eta: fmtEta(pr.eta) }] : ['sf.sorting', { p: Math.round(100 * pr.sorting) }],
          }),
        abort.signal,
      );
      // another video or project was opened meanwhile: these keys don't fit it
      if (lsKey.current !== forVideo || stateRef.current.project.fps !== fps) return end(['tr.stopped']);
      flushSync(() => update((p) => ({ ...p, shuttle: mergeFoundKeys(p.shuttle, keys, o.startF, lastF, p.shuttleStep, fps) })));
      if (keys.length) void startMarks();
      const s = ((performance.now() - t0) / 1000).toFixed(1);
      const n = keys.filter((k) => !k.hidden).length;
      if (error) end(['sf.early', { s, n, err: errText(error) }]);
      else if (abort.signal.aborted) end(['sf.stopped', { s, n }]);
      else end([n ? 'sf.done' : 'sf.none', { s, n, dev }]);
    } catch (err) {
      if (!abort.signal.aborted) console.error(err);
      end(abort.signal.aborted ? ['tr.stopped'] : ['sf.failed', { err: errText(err) }]);
    }
  };

  // ---- export
  const startExport = async (o: { startF: number; endF: number; audio: boolean; bitrate: number; format: ExportFormat }) => {
    const v = videoRef.current;
    if (!v) return;
    const abort = new AbortController();
    exportAbort.current = abort;
    setExp((s) => ({ ...s, running: true, progress: 0, error: null }));
    try {
      await courtReady(abort.signal);
    } catch {
      return setExp((s) => ({ ...s, running: false }));
    }
    // nothing can be edited while it is written
    const { url: src, file: opened, project: p, derived: d, court: map } = stateRef.current;
    if (!src || !opened) return setExp((s) => ({ ...s, running: false }));
    if (exp.url) URL.revokeObjectURL(exp.url);
    setExp({ running: true, progress: 0, url: null, size: 0, format: o.format, error: null });
    const onProgress = (progress: number) => setExp((s) => ({ ...s, progress }));
    try {
      let blob: Blob;
      if (o.format === 'mp4') {
        v.pause();
        blob = await exportMp4({
          ...o,
          source: { src, file: opened },
          width: v.videoWidth,
          height: v.videoHeight,
          fps: p.fps,
          draw: (ctx, picture, f) => renderScene(ctx, picture, f, p, d, map.at(f), null),
          onProgress,
          signal: abort.signal,
        });
      } else {
        const c = document.createElement('canvas');
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        exportCanvasRef.current = c;
        stateRef.current.exporting = true;
        blob = await recordWebm({
          ...o,
          video: v,
          canvas: c,
          fps: p.fps,
          onProgress,
          signal: {
            get cancelled() {
              return abort.signal.aborted;
            },
          },
        });
        exportCanvasRef.current = null;
      }
      setExp({ running: false, progress: 1, url: URL.createObjectURL(blob), size: blob.size, format: o.format, error: null });
    } catch (err) {
      if (!abort.signal.aborted) console.error(err);
      setExp({ running: false, progress: 0, url: null, size: 0, format: o.format, error: abort.signal.aborted ? null : ['ex.failed', { err: errText(err) }] });
    }
  };

  // ---- project file
  const saveJson = () => {
    const blob = new Blob([JSON.stringify(project, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (file?.name.replace(/\.[^.]+$/, '') ?? 'project') + '.hud.json';
    a.click();
  };
  const loadJson = async (f: File) => {
    try {
      const loaded = mergeProject(JSON.parse(await f.text()));
      camAbort.current?.abort();
      setCam(CAM_IDLE);
      setProject(loaded);
    } catch {
      alert(t('badProject'));
    }
  };

  const stageCursor = mode === 'calibrate' || mode === 'players' || mode === 'shuttle' ? 'crosshair' : view.z > 1 ? 'grab' : 'default';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          BADMINTON<span>//</span>HUD <small>{t('editor')}</small>
        </div>
        <label className="file-btn">
          {t('openVideo')}
          <input type="file" accept="video/*" data-testid="file-input" onChange={(e) => e.target.files?.[0] && openFile(e.target.files[0])} />
        </label>
        <span className="fname">{file?.name ?? t('noVideo')}</span>
        <label className="fps">
          FPS
          <FpsInput value={project.fps} disabled={busy || find.running} onCommit={(v) => update((p) => rescaleFps(p, v))} />
          {fpsNote && <small>{t(...fpsNote)}</small>}
        </label>
        <div className="spacer" />
        <div className="seg" role="group" aria-label={t('language')}>
          {LANGS.map(([id, name]) => (
            <button key={id} lang={id} className={lang === id ? 'on' : ''} onClick={() => setLang(id)} data-testid={`lang-${id}`}>
              {name}
            </button>
          ))}
        </div>
        <button onClick={saveJson} disabled={!file}>
          {t('saveProject')}
        </button>
        <label className="file-btn ghost">
          {t('loadProject')}
          <input type="file" accept=".json,application/json" onChange={(e) => e.target.files?.[0] && loadJson(e.target.files[0])} />
        </label>
      </header>

      <main className="main">
        <section className="stage-col">
          <div className="stage">
            <video ref={videoRef} src={url ?? undefined} onLoadedMetadata={onLoadedMeta} playsInline preload="auto" hidden />
            <canvas
              ref={canvasRef}
              data-testid="stage"
              style={{ cursor: stageCursor }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                press.current = null;
                setDragIndex(null);
              }}
              onPointerLeave={() => setHoverCourt(null)}
            />
            {!url && (
              <div className="empty">
                <p>{t('emptyTitle')}</p>
                <p className="muted">{t('emptyText')}</p>
              </div>
            )}
            {exp.running && <div className="rec">{cam.running ? t('cam.wait') : `● REC ${Math.round(exp.progress * 100)}%`}</div>}
          </div>
          <div className="transport">
            <button onClick={() => seek(0)} disabled={busy} title={t('toStart')}>
              ⏮
            </button>
            <button onClick={() => seek(frame - 1)} disabled={busy} title={t('prevFrame')} data-testid="prev">
              ◀︎|
            </button>
            <button className="play" onClick={togglePlay} disabled={busy} data-testid="play">
              {playing ? '❚❚' : '▶'}
            </button>
            <button onClick={() => seek(frame + 1)} disabled={busy} title={t('nextFrame')} data-testid="next">
              |▶︎
            </button>
            <span className="tc" data-testid="frame">
              {timecode(frame, project.fps)} · F{frame}/{Math.max(0, n - 1)}
            </span>
            <span className="spacer cam-note muted small" data-testid="cam-note">
              {cam.running && mode !== 'calibrate' && t('cam.running', { p: cam.percent })}
            </span>
            <div className="seg zoom">
              <button onClick={() => zoomBy(1 / 1.5)} disabled={!duration || view.z <= 1} title={t('zoomOut')} data-testid="zoom-out">
                −
              </button>
              <button onClick={() => setView(FIT)} disabled={!duration || view.z <= 1} title={t('zoomFit')} data-testid="zoom-fit">
                {Math.round(view.z * 100)}%
              </button>
              <button onClick={() => zoomBy(1.5)} disabled={!duration || view.z >= MAX_ZOOM} title={t('zoomIn')} data-testid="zoom-in">
                +
              </button>
            </div>
            <button onClick={() => update((p) => ({ ...p, inF: frame }))} title={t('setIn')}>
              {t('in')} {project.inF ?? '–'}
            </button>
            <button onClick={() => update((p) => ({ ...p, outF: frame }))} title={t('setOut')}>
              {t('out')} {project.outF ?? '–'}
            </button>
            <button onClick={() => update((p) => ({ ...p, inF: null, outF: null }))}>{t('clear')}</button>
          </div>
          <Timeline n={n} frame={frame} project={project} derived={derived} moves={moves} onSeek={(f) => !busy && seek(f)} />
          <p className="keys-help muted">{t('keysHelp')}</p>
        </section>

        <aside className="sidebar">
          <nav className="tabs">
            {TABS.map((m) => (
              <button key={m} className={mode === m ? 'on' : ''} onClick={() => (setMode(m), setView(FIT))} data-testid={`tab-${m}`}>
                {t(`tab.${m}`)}
              </button>
            ))}
          </nav>
          {mode === 'calibrate' && (
            <CalibratePanel
              project={project}
              update={update}
              court={court}
              frame={frame}
              hoverCourt={hoverCourt}
              cam={cam}
              camDue={camDue}
              moves={moves}
              onCamStop={stopCam}
              onCamAgain={() => setCam({ ...CAM_IDLE, again: true })}
              onCamReset={() => update((p) => resetPlace(p, frame, vsize.w))}
              onSeek={(f) => !busy && seek(f)}
            />
          )}
          {mode === 'players' && (
            <PlayersPanel
              project={project}
              update={update}
              frame={frame}
              n={n}
              selected={selected}
              setSelected={setSelected}
              tool={tool}
              setTool={setTool}
              calib={court.base}
              track={track}
              blocked={find.running}
              onTrack={startTracking}
              onCancelTrack={() => trackAbort.current?.abort()}
              onDeleteKey={() => setSelKeys((keys) => removeKeyAt(keys, frame))}
              onHideFromHere={() =>
                setSelKeys((keys) => {
                  const cur = samplePlayer(keys, frame - 1);
                  let k = keys;
                  if (cur && frame > 0) k = upsertKey(k, { f: frame - 1, ...cur });
                  return upsertKey(k, { f: frame, x: 0, y: 0, hidden: true });
                })
              }
            />
          )}
          {mode === 'shuttle' && (
            <ShuttlePanel
              project={project}
              update={update}
              frame={frame}
              n={n}
              derived={derived}
              find={find}
              blocked={busy || !duration}
              onFind={startFind}
              marks={marks}
              onMarks={() => void startMarks()}
              onCancelFind={() => findAbort.current?.abort()}
              onMarkHidden={shuttleHidden}
              onToggleHit={shuttleToggleHit}
              onDeleteKey={shuttleDelete}
              onJumpKey={jumpKey}
              onSeek={seek}
            />
          )}
          {mode === 'hud' && <HudPanel project={project} update={update} frame={frame} derived={derived} onSeek={seek} />}
          {mode === 'export' && (
            <ExportPanel
              project={project}
              n={n}
              fileName={file?.name ?? 'video'}
              state={exp}
              blocked={find.running}
              onExport={startExport}
              onCancel={() => exportAbort.current?.abort()}
            />
          )}
        </aside>
      </main>
    </div>
  );
}
