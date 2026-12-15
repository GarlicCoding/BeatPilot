// Timeline canvas: draws the beat grid, notes, gesture previews and playhead, and forwards
// pointer/wheel input to the TimelineInteraction model.

import { CHART_RULES } from '../../core/chart';
import type { Judgment, Lane } from '../../core/types';
import { LANES, noteEnd, type EditorNote } from '../model/doc';
import type { ChartEditor } from '../model/editor';
import { gridLines, visibleDivision } from '../model/grid';
import { TimelineInteraction, type GesturePreview } from '../model/interaction';
import { DEFAULT_LAYOUT, Viewport, type ViewportLayout } from '../model/viewport';
import { fmtTime } from './dom';

const C = {
  bg: '#0b0f1a',
  laneA: '#0e1424',
  laneB: '#0b0f1a',
  sep: '#1f2a44',
  gutter: '#0f1628',
  bar: 'rgba(76, 201, 240, 0.55)',
  beat: 'rgba(241, 250, 238, 0.22)',
  sub: 'rgba(241, 250, 238, 0.07)',
  label: '#9aa7c2',
  cyan: '#4cc9f0',
  ink: '#f1faee',
  red: '#ff4d6d',
  gold: '#ffd166',
} as const;

const JUDGMENT_COLORS: Record<Judgment, string> = { PERFECT: '#ffd166', GREAT: '#06d6a0', GOOD: '#4cc9f0', MISS: '#ff4d6d' };

/** Lane colours per SPEC §5: outer lanes cyan, inner lanes white. */
export const laneColor = (lane: number): string => (lane === 0 || lane === 3 ? C.cyan : C.ink);

export interface TimelineOverlay {
  /** Playhead / cursor time. */
  playheadMs: number;
  playing: boolean;
  /** Head judgment per note id during a live test play. */
  judgments?: ReadonlyMap<number, Judgment>;
  /** HUD lines drawn at the top during test play. */
  hud?: string[];
}

export class TimelineView {
  readonly vp: Viewport;
  readonly ix: TimelineInteraction;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly layout: ViewportLayout = { ...DEFAULT_LAYOUT };
  private hoverPos: { x: number; y: number } | null = null;
  private pointer: { x: number; y: number } | null = null;
  private dirty = true;
  overlay: TimelineOverlay = { playheadMs: 0, playing: false };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly editor: ChartEditor,
    onSeek: (ms: number) => void,
    /** Called when zoom/scroll change (for saving view prefs). */
    private readonly onViewChange: () => void = () => {},
  ) {
    this.vp = new Viewport({ layout: this.layout });
    this.ix = new TimelineInteraction(editor, this.vp, onSeek);
    this.ctx = canvas.getContext('2d');
    this.bindInput();
    editor.onChange(() => this.invalidate());
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => this.resize()) : null;
    ro?.observe(canvas.parentElement ?? canvas);
    this.resize();
  }

  invalidate(): void { this.dirty = true; }

  resize(): void {
    const box = (this.canvas.parentElement ?? this.canvas).getBoundingClientRect();
    const w = Math.max(200, Math.floor(box.width));
    const hgt = Math.max(200, Math.floor(box.height));
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(hgt * dpr);
    this.vp.width = w;
    this.vp.height = hgt;
    this.layout.laneWidth = Math.max(48, Math.min(120, Math.floor((w - this.layout.gutter - 16) / LANES)));
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
  }

  zoom(factor: number, y = this.vp.height / 2): void {
    this.vp.zoomAt(factor, y);
    this.dirty = true;
    this.onViewChange();
  }

  /** Keep the playhead in view while playing (at ~30 % from the bottom). */
  follow(ms: number): void {
    const target = ms - (this.vp.height * 0.3 - this.layout.bottomPad) / this.vp.pxPerMs;
    this.vp.setScroll(target);
    this.dirty = true;
  }

  // ------------------------------------------------------------------------------------------
  // Input
  // ------------------------------------------------------------------------------------------

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private bindInput(): void {
    const cv = this.canvas;
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('pointerdown', (e) => {
      cv.focus();
      const p = this.local(e);
      this.pointer = p;
      if (this.ix.down(p.x, p.y, e.button, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, alt: e.altKey })) {
        cv.setPointerCapture(e.pointerId);
      }
      e.preventDefault();
      this.dirty = true;
    });
    cv.addEventListener('pointermove', (e) => {
      const p = this.local(e);
      this.pointer = p;
      this.hoverPos = p;
      if (this.ix.active) this.ix.move(p.x, p.y);
      this.dirty = true;
    });
    const end = (e: PointerEvent) => {
      if (!this.ix.active) return;
      const p = this.local(e);
      this.ix.up(p.x, p.y);
      if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
      this.pointer = null;
      this.dirty = true;
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', () => { this.ix.cancel(); this.dirty = true; });
    cv.addEventListener('pointerleave', () => { this.hoverPos = null; this.dirty = true; });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = this.local(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * this.vp.height : e.deltaY;
      if (e.ctrlKey || e.metaKey) this.zoom(Math.exp(-dy * 0.0015), p.y);
      else {
        this.vp.scrollByPx(-dy);
        if (this.ix.active) this.ix.move(p.x, p.y);
        this.dirty = true;
        this.onViewChange();
      }
    }, { passive: false });
  }

  /** Per-frame work: edge auto-scroll while dragging, redraw if needed. */
  frame(): void {
    const p = this.pointer;
    if (this.ix.active && p && this.ix.gesture?.kind !== 'seek') {
      const edge = 28;
      let d = 0;
      if (p.y < edge) d = (edge - p.y) * 0.6;
      else if (p.y > this.vp.height - edge) d = -(p.y - (this.vp.height - edge)) * 0.6;
      if (d !== 0) {
        this.vp.scrollByPx(d);
        this.ix.move(p.x, p.y);
        this.dirty = true;
      }
    }
    if (this.dirty || this.overlay.playing) this.draw();
  }

  // ------------------------------------------------------------------------------------------
  // Drawing
  // ------------------------------------------------------------------------------------------

  draw(): void {
    this.dirty = false;
    const g = this.ctx;
    if (!g) return;
    const vp = this.vp;
    const { gutter, laneWidth } = this.layout;
    const W = vp.width, H = vp.height;
    const ed = this.editor;
    const meta = ed.meta;

    g.fillStyle = C.bg;
    g.fillRect(0, 0, W, H);
    g.fillStyle = C.gutter;
    g.fillRect(0, 0, gutter, H);
    for (let l = 0; l < LANES; l++) {
      g.fillStyle = l % 2 ? C.laneB : C.laneA;
      g.fillRect(vp.laneX(l), 0, laneWidth, H);
    }

    // Region past the song end.
    const endY = vp.timeToY(meta.lengthMs);
    if (endY > 0) {
      g.fillStyle = 'rgba(255, 77, 109, 0.06)';
      g.fillRect(gutter, 0, LANES * laneWidth, Math.min(H, endY));
    }

    // Grid.
    const { from, to } = vp.visibleRange();
    const bpm = meta.bpm > 0 && Number.isFinite(meta.bpm) ? meta.bpm : 120;
    const offsetMs = Number.isFinite(meta.offsetMs) ? meta.offsetMs : 0;
    const div = visibleDivision(ed.division, bpm, vp.pxPerMs);
    const lines = div === 1
      ? gridLines(from, to, { bpm, offsetMs, division: 4 }).filter((l) => l.kind === 'bar')
      : gridLines(from, to, { bpm, offsetMs, division: div });
    g.font = '11px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'middle';
    let lastLabelY = Infinity;
    for (const ln of lines) {
      const y = Math.round(vp.timeToY(ln.t)) + 0.5;
      g.strokeStyle = ln.kind === 'bar' ? C.bar : ln.kind === 'beat' ? C.beat : C.sub;
      g.lineWidth = ln.kind === 'bar' ? 1.5 : 1;
      g.beginPath();
      g.moveTo(ln.kind === 'bar' ? gutter - 10 : gutter, y);
      g.lineTo(vp.lanesRight, y);
      g.stroke();
      if (ln.kind === 'bar' && lastLabelY - y > 14) {
        g.fillStyle = C.cyan;
        g.textAlign = 'left';
        g.fillText(String(ln.bar), 4, y - 7);
        g.fillStyle = C.label;
        g.fillText(fmtTime(ln.t).slice(0, -2), 4, y + 6);
        lastLabelY = y;
      }
    }

    // Lane separators.
    g.strokeStyle = C.sep;
    g.lineWidth = 2;
    for (let l = 0; l <= LANES; l++) {
      const x = vp.laneX(l);
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    }

    // Song end line.
    if (endY > -2 && endY < H + 2) {
      g.strokeStyle = C.red;
      g.setLineDash([6, 4]);
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(gutter, endY); g.lineTo(vp.lanesRight, endY); g.stroke();
      g.setLineDash([]);
      g.fillStyle = C.red;
      g.textAlign = 'right';
      g.fillText('END', vp.lanesRight - 4, endY - 8);
    }

    // Notes.
    const preview = this.ix.preview();
    const moving = preview?.kind === 'move' && (preview.dt !== 0 || preview.dLane !== 0) ? new Set(preview.ids) : null;
    const resizing = preview?.kind === 'resize' ? preview : null;
    const bad = ed.validate().badIds;
    const judg = this.overlay.judgments;
    for (const n of ed.notes) {
      if (noteEnd(n) < from - 50 || n.t > to + 50) continue;
      let shown: EditorNote = n;
      if (resizing && resizing.id === n.id) shown = resizedNote(n, resizing.endT);
      this.drawNote(shown, {
        alpha: moving?.has(n.id) ? 0.3 : 1,
        selected: ed.selection.has(n.id),
        bad: bad.has(n.id),
        judgment: judg?.get(n.id) ?? null,
      });
    }
    if (preview) this.drawPreview(preview);
    else if (this.hoverPos && !this.overlay.playing) {
      const hv = this.ix.hover(this.hoverPos.x, this.hoverPos.y);
      if (hv) this.drawNote({ id: -1, t: hv.t, lane: hv.lane, type: 'tap' }, { alpha: 0.25 });
    }

    // Base line (time = scroll) and playhead.
    const ph = this.overlay.playheadMs;
    const py = vp.timeToY(ph);
    if (py >= -2 && py <= H + 2) {
      g.strokeStyle = C.red;
      g.lineWidth = 2;
      g.shadowColor = C.red;
      g.shadowBlur = this.overlay.playing ? 10 : 0;
      g.beginPath(); g.moveTo(0, py); g.lineTo(vp.lanesRight, py); g.stroke();
      g.shadowBlur = 0;
      g.fillStyle = C.red;
      g.beginPath(); g.moveTo(0, py - 6); g.lineTo(8, py); g.lineTo(0, py + 6); g.fill();
      g.textAlign = 'right';
      g.fillText(fmtTime(ph), gutter - 4, py - 9);
    }

    // HUD.
    const hud = this.overlay.hud;
    if (hud && hud.length) {
      g.fillStyle = 'rgba(17, 23, 41, 0.88)';
      g.fillRect(gutter + 6, 6, Math.min(LANES * laneWidth - 12, 260), 10 + hud.length * 16);
      g.textAlign = 'left';
      g.font = '12px ui-monospace, Menlo, Consolas, monospace';
      hud.forEach((line, i) => {
        g.fillStyle = i === 0 ? C.gold : C.ink;
        g.fillText(line, gutter + 14, 16 + i * 16);
      });
    }
  }

  private drawNote(n: EditorNote, o: { alpha?: number; selected?: boolean; bad?: boolean; judgment?: Judgment | null }): void {
    const g = this.ctx!;
    const r = this.vp.noteRect(n);
    const col = laneColor(n.lane);
    g.globalAlpha = o.alpha ?? 1;
    if (n.type === 'hold') {
      g.fillStyle = col;
      g.globalAlpha = (o.alpha ?? 1) * 0.45;
      g.fillRect(r.x + 8, r.y, r.w - 16, r.h - this.layout.noteHeight / 2);
      g.globalAlpha = o.alpha ?? 1;
      g.fillRect(r.x + 2, r.y, r.w - 4, 4); // tail cap / resize handle
    }
    g.fillStyle = o.judgment ? JUDGMENT_COLORS[o.judgment] : col;
    roundRect(g, r.x, r.headY, r.w, this.layout.noteHeight, 4);
    g.fill();
    if (o.selected || o.bad) {
      g.lineWidth = 2;
      g.strokeStyle = o.bad ? C.red : C.gold;
      g.shadowColor = g.strokeStyle;
      g.shadowBlur = 8;
      roundRect(g, r.x - 2, r.y - 2, r.w + 4, r.h + 4, 5);
      g.stroke();
      g.shadowBlur = 0;
    }
    g.globalAlpha = 1;
  }

  private drawPreview(p: GesturePreview): void {
    const g = this.ctx!;
    const ed = this.editor;
    switch (p.kind) {
      case 'create':
        this.drawNote(
          p.isHold ? { id: -1, t: p.t, lane: p.lane, type: 'hold', dur: p.dur } : { id: -1, t: p.t, lane: p.lane, type: 'tap' },
          { alpha: 0.6 },
        );
        break;
      case 'move':
        if (p.dt === 0 && p.dLane === 0) break;
        for (const id of p.ids) {
          const n = ed.getNote(id);
          if (n) this.drawNote({ ...n, t: n.t + p.dt, lane: (n.lane + p.dLane) as Lane }, { alpha: 0.85, selected: true });
        }
        break;
      case 'resize':
        break; // drawn in place
      case 'box': {
        const x0 = this.vp.laneX(p.lane0), x1 = this.vp.laneX(p.lane1 + 1);
        const y0 = this.vp.timeToY(p.t1), y1 = this.vp.timeToY(p.t0);
        g.fillStyle = 'rgba(76, 201, 240, 0.12)';
        g.strokeStyle = C.cyan;
        g.lineWidth = 1;
        g.fillRect(x0, y0, x1 - x0, y1 - y0);
        g.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0 - 1, y1 - y0 - 1);
        break;
      }
    }
  }
}

function resizedNote(n: EditorNote, endT: number): EditorNote {
  const dur = endT - n.t;
  return dur >= CHART_RULES.minHoldDur ? { ...n, type: 'hold', dur } : { id: n.id, t: n.t, lane: n.lane, type: 'tap' };
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
