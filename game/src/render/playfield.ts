// PlayfieldRenderer — Canvas2D implementation of SPEC §5.
//
// Layer order (each frame, SPEC §5.1 — identical to ai/beatpilot/render.py):
//   1. background #0b0f1a (full canvas)
//   2. lane separators (#1f2a44, cols [b-1,b+1) for b = 80,160,240,320,400)
//   3. pressed-lane highlights (25% pre-blended, rows [640,720))
//   4. hold bodies (opaque 45% pre-blended colour, 48 px wide)
//   5. note heads (72×18)
//   6. judge line (#ff4d6d, rows [610,614), x∈[80,400)) — on top of notes
//   7. decorative effects (keycaps, hit flashes, judgment popup) — clipped to y >= 640
//   8. HUD — clipped to the side gutters
//
// Layers 1–6 are axis-aligned solid rectangles on whole logical pixels, clipped only to the
// canvas, so at devicePixelRatio 1 they match the Python renderer bit-for-bit.

import type { NoteState, JudgmentEvent, ScoreState } from '../core/types';
import {
  BACKGROUND, HEIGHT, HIGHLIGHT_COLORS, highlightRect, JUDGE_COLOR, LANES, WIDTH, SEPARATOR_COLOR,
  holdBodyRect, holdColor, isRectVisible, judgeLineRect, lookaheadMs, noteColor, noteRect,
  separatorRects, type Rect,
} from './geometry';
import { drawHitFlashes, drawJudgmentPopup, drawKeycaps } from './effects';
import { drawHud } from './hud';

export interface RenderFrame {
  /** Song time in ms. */
  now: number;
  /** Scroll speed in px/ms (SPEC default 0.6). */
  speed: number;
  notes: NoteState[];
  /** Key-down state per lane. */
  pressed: boolean[];
  /** Recent judgment events, chronological; expired ones are ignored. */
  effects: JudgmentEvent[];
  score: ScoreState;
  title: string;
  /** Optional song length for the progress bar; defaults to the end of the last note. */
  durationMs?: number;
}

export interface RendererOptions {
  /** Inject a 2D context (tests, OffscreenCanvas). Defaults to canvas.getContext('2d'). */
  context?: CanvasRenderingContext2D;
  /** Fixed device pixel ratio; defaults to window.devicePixelRatio, re-read every frame. */
  dpr?: number;
  /** Labels drawn on the lane keycaps, e.g. ['D','F','J','K']. */
  keyLabels?: string[];
  /** Draw the HUD (default true). Disable for a pure SPEC playfield (e.g. vision captures). */
  hud?: boolean;
  /** Draw effects (default true). */
  effects?: boolean;
}

/** What a note contributes to the frame (pure; exported for tests). */
export interface NoteDrawList {
  bodies: { rect: Rect; color: string }[];
  heads: { rect: Rect; color: string }[];
}

/** Highlight rectangles + colours for the pressed lanes (pure; exported for tests). */
export function pressedHighlights(pressed: readonly boolean[]): { rect: Rect; color: string }[] {
  const out: { rect: Rect; color: string }[] = [];
  for (let lane = 0; lane < LANES; lane++) {
    if (pressed[lane]) out.push({ rect: highlightRect(lane), color: HIGHLIGHT_COLORS[lane] });
  }
  return out;
}

/** Intersect a rect with the vertical band [minY, maxY). Returns null if empty. */
export function clipRectY(r: Rect, minY: number, maxY: number): Rect | null {
  const y0 = Math.max(r.y, minY);
  const y1 = Math.min(r.y + r.h, maxY);
  if (y1 <= y0 || r.w <= 0) return null;
  return { x: r.x, y: y0, w: r.w, h: y1 - y0 };
}

/**
 * Decide which rectangles to draw for the given notes at time `now`.
 *  - tap: head drawn while unjudged.
 *  - hold, unjudged head: body (tail→head) + head.
 *  - hold, active (holding, tail unjudged): body only, rows [yb_tail, 612).
 *  - anything judged (or a MISSed hold): nothing.
 * Off-screen notes are culled; iteration stops at the first head beyond the look-ahead window
 * (notes are sorted by t, SPEC §2).
 */
export function buildNoteDrawList(notes: readonly NoteState[], now: number, speed: number,
  maxY: number = HEIGHT): NoteDrawList {
  const bodies: NoteDrawList['bodies'] = [];
  const heads: NoteDrawList['heads'] = [];
  const ahead = lookaheadMs(speed);

  for (let i = 0; i < notes.length; i++) {
    const ns = notes[i];
    const { t, lane, type } = ns.note;
    if (t - now > ahead) break;

    if (type === 'hold') {
      const dur = ns.note.dur ?? 0;
      const unjudged = ns.head === null;
      const active = ns.holding && ns.head !== null && ns.head !== 'MISS' && ns.tail === null;
      if (!unjudged && !active) continue;
      const body = clipRectY(holdBodyRect(now, t, dur, lane, speed, active), 0, maxY);
      if (body) bodies.push({ rect: body, color: holdColor(lane) });
      if (unjudged) {
        const head = clipRectY(noteRect(now, t, lane, speed), 0, maxY);
        if (head) heads.push({ rect: head, color: noteColor(lane) });
      }
    } else {
      if (ns.head !== null) continue;
      const r = noteRect(now, t, lane, speed);
      if (!isRectVisible(r, 0, maxY)) continue;
      const head = clipRectY(r, 0, maxY);
      if (head) heads.push({ rect: head, color: noteColor(lane) });
    }
  }
  return { bodies, heads };
}

/** Song length estimate: end of the last note (taps end at t, holds at t+dur). */
export function notesEndMs(notes: readonly NoteState[]): number {
  let end = 0;
  for (const ns of notes) end = Math.max(end, ns.note.t + (ns.note.dur ?? 0));
  return end;
}

export class PlayfieldRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly opts: RendererOptions;
  private dpr = 0;

  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    this.canvas = canvas;
    this.opts = options;
    const ctx = options.context ?? canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('PlayfieldRenderer: 2D canvas context unavailable');
    this.ctx = ctx;
    this.resize();
  }

  /** Current device pixel ratio used for the backing store. */
  get pixelRatio(): number {
    return this.dpr;
  }

  /**
   * Size the backing store to WIDTH×HEIGHT × devicePixelRatio for crisp HiDPI output. CSS size is
   * set to the logical size only if the page hasn't styled the canvas itself. Cheap to call
   * every frame; it only touches the canvas when the ratio changed.
   */
  resize(): void {
    const raw = this.opts.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1);
    const dpr = raw && raw > 0 ? raw : 1;
    if (dpr === this.dpr) return;
    this.dpr = dpr;
    this.canvas.width = Math.round(WIDTH * dpr);
    this.canvas.height = Math.round(HEIGHT * dpr);
    const style = this.canvas.style;
    if (style && !style.width && !style.height) {
      style.width = `${WIDTH}px`;
      style.height = `${HEIGHT}px`;
    }
  }

  draw(frame: RenderFrame): void {
    this.resize();
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;

    this.drawStatic();
    for (const { rect, color } of pressedHighlights(frame.pressed)) {
      ctx.fillStyle = color;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
    this.drawNotes(frame.notes, frame.now, frame.speed);
    this.drawJudgeLine();

    if (this.opts.effects !== false) {
      drawKeycaps(ctx, frame.pressed, this.opts.keyLabels);
      drawHitFlashes(ctx, frame.effects, frame.now);
      drawJudgmentPopup(ctx, frame.effects, frame.now);
    }
    if (this.opts.hud !== false) {
      const dur = frame.durationMs ?? notesEndMs(frame.notes);
      drawHud(ctx, {
        score: frame.score,
        title: frame.title,
        progress: dur > 0 ? frame.now / dur : 0,
      });
    }
  }

  private drawStatic(): void {
    const ctx = this.ctx;
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = SEPARATOR_COLOR;
    for (const r of separatorRects()) ctx.fillRect(r.x, r.y, r.w, r.h);
  }

  private drawNotes(notes: readonly NoteState[], now: number, speed: number): void {
    const ctx = this.ctx;
    const { bodies, heads } = buildNoteDrawList(notes, now, speed);
    for (const { rect, color } of bodies) {
      ctx.fillStyle = color;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
    for (const { rect, color } of heads) {
      ctx.fillStyle = color;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  }

  private drawJudgeLine(): void {
    const r = judgeLineRect();
    this.ctx.fillStyle = JUDGE_COLOR;
    this.ctx.fillRect(r.x, r.y, r.w, r.h);
  }
}
