import { useEffect, useRef } from 'react';
import type { Project } from '../types';
import type { Derived } from '../analysis/derive';
import type { CameraMove } from '../calibration/moves';
import { clock } from '../calibration/scan';
import { t } from '../i18n';

interface Props {
  n: number;
  frame: number;
  project: Project;
  derived: Derived;
  moves: CameraMove[];
  onSeek: (f: number) => void;
}

/** Scrubber with keyframe lanes: one per player, one for the shuttle, plus markers for shots, rally ends and camera moves. */
export function Timeline({ n, frame, project, derived, moves, onSeek }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth;
    const H = c.clientHeight;
    c.width = W * dpr;
    c.height = H * dpr;
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#070d0f';
    ctx.fillRect(0, 0, W, H);
    const X = (f: number) => (f / Math.max(1, n - 1)) * W;
    if (project.inF !== null || project.outF !== null) {
      const a = X(project.inF ?? 0);
      const b = X(project.outF ?? n - 1);
      ctx.fillStyle = 'rgba(57,255,20,0.10)';
      ctx.fillRect(a, 0, b - a, H);
    }
    const lanes = project.numPlayers + 1;
    const laneH = (H - 10) / lanes;
    project.players.slice(0, project.numPlayers).forEach((pl, i) => {
      ctx.fillStyle = pl.color;
      const y = 4 + i * laneH;
      for (const k of pl.keys) {
        if (k.hidden) {
          ctx.fillStyle = '#ff3b3b';
          ctx.fillRect(X(k.f) - 1, y, 2, laneH - 2);
          ctx.fillStyle = pl.color;
        } else {
          ctx.globalAlpha = k.pred ? 0.35 : 1;
          ctx.fillRect(X(k.f), y + 1, 1.2, laneH - 4);
          ctx.globalAlpha = 1;
        }
      }
    });
    const sy = 4 + project.numPlayers * laneH;
    for (const k of project.shuttle) {
      ctx.fillStyle = k.hidden ? '#ff3b3b' : k.hit ? '#ff3df2' : '#00e5ff';
      ctx.globalAlpha = k.auto ? 0.5 : 1;
      ctx.fillRect(X(k.f), sy + 1, k.hit ? 2 : 1.2, laneH - 4);
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#39ff14';
    for (const f of derived.shuttle.shotFrames) {
      ctx.beginPath();
      ctx.moveTo(X(f), H - 1);
      ctx.lineTo(X(f) - 3, H - 6);
      ctx.lineTo(X(f) + 3, H - 6);
      ctx.fill();
    }
    // rally ends: yellow while nobody was chosen as the loser
    for (const e of derived.rallyEnds) {
      ctx.fillStyle = e.losers.length || e.source === 'manual' ? '#ff3b3b' : '#ffd23b';
      ctx.fillRect(X(e.f) - 1, H - 9, 2, 9);
    }
    // camera moves: the triangle hangs from the top, away from the shots and rally ends
    ctx.fillStyle = '#ffa52b';
    for (const m of moves) {
      const x = X(m.f);
      ctx.fillRect(x - 0.5, 0, 1, H);
      ctx.beginPath();
      ctx.moveTo(x, 7);
      ctx.lineTo(x - 4, 0);
      ctx.lineTo(x + 4, 0);
      ctx.fill();
    }
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#39ff14';
    ctx.shadowBlur = 6;
    ctx.fillRect(X(frame) - 1, 0, 2, H);
  }, [n, frame, project, derived, moves]);

  const seekFromEvent = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const k = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    onSeek(Math.round(k * (n - 1)));
  };

  const nameMove = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const m = moves.find((q) => Math.abs((q.f / Math.max(1, n - 1)) * r.width - (e.clientX - r.left)) < 5);
    ref.current!.title = m ? `${t('cam.mark')} ${clock(m.f, project.fps)}` : '';
  };

  return (
    <canvas
      ref={ref}
      className="timeline"
      data-testid="timeline"
      onPointerDown={(e) => {
        dragging.current = true;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        seekFromEvent(e);
      }}
      onPointerMove={(e) => (dragging.current ? seekFromEvent(e) : nameMove(e))}
      onPointerUp={() => (dragging.current = false)}
    />
  );
}
