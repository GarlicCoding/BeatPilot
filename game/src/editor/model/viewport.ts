// Timeline geometry: maps song time <-> screen y and x <-> lane. Pure, unit-tested.
//
// Time runs *upward* (like the game, where notes fall towards the judge line at the bottom):
// `scrollMs` is the song time shown at the bottom reference line `y = height - bottomPad`.

import type { Lane } from '../../core/types';
import { LANES, noteEnd, type EditorNote } from './doc';

export const MIN_PX_PER_MS = 0.02;
export const MAX_PX_PER_MS = 2;

export interface ViewportLayout {
  /** Left gutter width (time ruler) in CSS px. */
  gutter: number;
  laneWidth: number;
  /** Distance from the bottom edge to the time = scrollMs line. */
  bottomPad: number;
  noteHeight: number;
}

/** Default padding (px) `ensureVisible` keeps between a target time and the viewport edges. */
export const ENSURE_MARGIN_PX = 80;

export const DEFAULT_LAYOUT: ViewportLayout = { gutter: 72, laneWidth: 80, bottomPad: 48, noteHeight: 14 };

export class Viewport {
  pxPerMs: number;
  scrollMs: number;
  width: number;
  height: number;
  readonly layout: ViewportLayout;

  constructor(opts: Partial<{ pxPerMs: number; scrollMs: number; width: number; height: number; layout: ViewportLayout }> = {}) {
    this.pxPerMs = opts.pxPerMs ?? 0.25;
    this.scrollMs = opts.scrollMs ?? 0;
    this.width = opts.width ?? 480;
    this.height = opts.height ?? 720;
    this.layout = opts.layout ?? DEFAULT_LAYOUT;
  }

  get baseY(): number { return this.height - this.layout.bottomPad; }
  get lanesX(): number { return this.layout.gutter; }
  get lanesRight(): number { return this.layout.gutter + LANES * this.layout.laneWidth; }

  timeToY(t: number): number { return this.baseY - (t - this.scrollMs) * this.pxPerMs; }
  yToTime(y: number): number { return this.scrollMs + (this.baseY - y) / this.pxPerMs; }

  /** Visible time range [from, to]. */
  visibleRange(): { from: number; to: number } {
    return { from: this.yToTime(this.height), to: this.yToTime(0) };
  }

  laneX(lane: number): number { return this.layout.gutter + lane * this.layout.laneWidth; }

  /** Lane under x, or null when outside the lanes (e.g. in the gutter). */
  laneAt(x: number): Lane | null {
    const i = Math.floor((x - this.layout.gutter) / this.layout.laneWidth);
    return i >= 0 && i < LANES ? (i as Lane) : null;
  }

  /** Lane under x, clamped to 0..3 (for drags that leave the lanes). */
  laneAtClamped(x: number): Lane {
    const i = Math.floor((x - this.layout.gutter) / this.layout.laneWidth);
    return Math.min(LANES - 1, Math.max(0, i)) as Lane;
  }

  /** Scroll by a pixel delta (positive = later in the song); never before -bottom margin. */
  scrollByPx(dy: number): void {
    this.setScroll(this.scrollMs + dy / this.pxPerMs);
  }

  /**
   * Lowest allowed scroll. Leaves room below t = 0 so the first notes are not glued to the edge:
   * t = 0 may rise at least one `bottomPad` above the base line, and far enough that
   * `ensureVisible(0)` can honour its default margin.
   */
  get minScrollMs(): number {
    const { bottomPad } = this.layout;
    return -Math.max(bottomPad, ENSURE_MARGIN_PX - bottomPad) / this.pxPerMs;
  }

  setScroll(ms: number): void {
    this.scrollMs = Math.max(this.minScrollMs, ms);
  }

  /** Zoom by `factor`, keeping the time under screen y fixed. */
  zoomAt(factor: number, y: number): void {
    const t = this.yToTime(y);
    this.pxPerMs = Math.min(MAX_PX_PER_MS, Math.max(MIN_PX_PER_MS, this.pxPerMs * factor));
    this.scrollMs = t - (this.baseY - y) / this.pxPerMs;
    this.setScroll(this.scrollMs);
  }

  /** Scroll so time t is visible with `marginPx` padding; returns true if it scrolled. */
  ensureVisible(t: number, marginPx = ENSURE_MARGIN_PX): boolean {
    const y = this.timeToY(t);
    if (y < marginPx) { this.setScroll(t - (this.baseY - marginPx) / this.pxPerMs); return true; }
    if (y > this.height - marginPx) { this.setScroll(t - (this.baseY - (this.height - marginPx)) / this.pxPerMs); return true; }
    return false;
  }

  /** Screen rect of a note head (and hold body if any). `y` is the top, `h` the height. */
  noteRect(n: { t: number; lane: number; type: EditorNote['type']; dur?: number }): { x: number; y: number; w: number; h: number; headY: number } {
    const { laneWidth, noteHeight } = this.layout;
    const x = this.laneX(n.lane) + 4;
    const w = laneWidth - 8;
    const headBottom = this.timeToY(n.t);
    const top = Math.min(headBottom - noteHeight, this.timeToY(noteEnd(n)));
    return { x, y: top, w, h: headBottom - top, headY: headBottom - noteHeight };
  }
}

export type HitPart = 'head' | 'body' | 'tail';

export interface Hit {
  id: number;
  part: HitPart;
}

/** Pixels from a hold's top edge that count as grabbing its tail (for resizing). */
export const TAIL_GRAB_PX = 7;

/**
 * Topmost note under (x, y). Later notes win ties (they are drawn on top). For holds, the top
 * `TAIL_GRAB_PX` pixels are the tail handle (resize), the bottom `noteHeight` the head.
 */
export function hitTest(notes: readonly EditorNote[], x: number, y: number, vp: Viewport): Hit | null {
  const lane = vp.laneAt(x);
  if (lane === null) return null;
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i];
    if (n.lane !== lane) continue;
    const r = vp.noteRect(n);
    if (y < r.y - 2 || y > r.y + r.h + 2) continue;
    if (n.type === 'hold') {
      if (y <= r.y + TAIL_GRAB_PX && r.h > vp.layout.noteHeight + TAIL_GRAB_PX) return { id: n.id, part: 'tail' };
      return { id: n.id, part: y >= r.headY ? 'head' : 'body' };
    }
    return { id: n.id, part: 'head' };
  }
  return null;
}

/** Ids of notes intersecting the time/lane box (inclusive). */
export function notesInBox(notes: readonly EditorNote[], t0: number, t1: number, lane0: number, lane1: number): number[] {
  const [ta, tb] = t0 <= t1 ? [t0, t1] : [t1, t0];
  const [la, lb] = lane0 <= lane1 ? [lane0, lane1] : [lane1, lane0];
  return notes.filter((n) => n.lane >= la && n.lane <= lb && noteEnd(n) >= ta && n.t <= tb).map((n) => n.id);
}
