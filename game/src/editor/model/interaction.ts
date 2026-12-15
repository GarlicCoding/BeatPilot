// Pointer gesture state machine for the timeline. Pure (no DOM): the view forwards pointer
// positions in CSS px and this class turns them into ChartEditor operations, so every mouse
// behaviour is unit-testable.
//
// Gestures (left button):
//   empty lane, click           → add tap at the snapped time
//   empty lane, drag vertically → create a hold spanning the drag (snapped)
//   Shift + drag on empty space → box select (Ctrl/Cmd adds to the selection)
//   note head/body, drag        → move the selection (time snapped, lane by lane), one undo step
//   Ctrl/Cmd/Shift + click note → toggle it in the selection
//   hold tail handle, drag      → resize the hold
//   gutter (time ruler) click   → set the playback cursor
// Right button on a note deletes it; Alt held while dragging disables snapping for that gesture.

import { CHART_RULES } from '../../core/chart';
import type { Lane } from '../../core/types';
import { noteEnd } from './doc';
import type { ChartEditor } from './editor';
import { hitTest, notesInBox, type Viewport } from './viewport';

export interface PointerMods {
  shift?: boolean;
  /** Ctrl or Cmd. */
  ctrl?: boolean;
  alt?: boolean;
}

/** Pixels the pointer must travel before a press turns into a drag. */
export const DRAG_THRESHOLD_PX = 4;

export type Gesture =
  | { kind: 'create'; lane: Lane; t0: number; t1: number; x0: number; y0: number; dragged: boolean }
  | { kind: 'move'; ids: number[]; anchorT: number; anchorLane: Lane; t: number; lane: Lane; x0: number; y0: number; dragged: boolean; clickId: number | null }
  | { kind: 'resize'; id: number; endT: number }
  | { kind: 'box'; t0: number; t1: number; lane0: Lane; lane1: Lane; additive: boolean }
  | { kind: 'seek'; t: number };

/** What the view should draw for the gesture in progress (all times already snapped). */
export type GesturePreview =
  | { kind: 'create'; lane: Lane; t: number; dur: number; isHold: boolean }
  | { kind: 'move'; ids: number[]; dt: number; dLane: number }
  | { kind: 'resize'; id: number; endT: number }
  | { kind: 'box'; t0: number; t1: number; lane0: Lane; lane1: Lane };

export class TimelineInteraction {
  private g: Gesture | null = null;
  private alt = false;
  /** Modifiers of the press that started a 'move' gesture (decides click behaviour on release). */
  private clickMods: PointerMods = {};

  constructor(
    private readonly editor: ChartEditor,
    private readonly vp: Viewport,
    /** Called when the user clicks the time ruler (song ms). */
    private readonly onSeek: (ms: number) => void = () => {},
  ) {}

  get gesture(): Readonly<Gesture> | null { return this.g; }
  get active(): boolean { return this.g !== null; }

  private snap(t: number): number {
    return this.alt ? Math.max(0, Math.round(t)) : this.editor.snap(t);
  }

  /** Returns true if the press started a gesture (the view should capture the pointer). */
  down(x: number, y: number, button = 0, mods: PointerMods = {}): boolean {
    this.cancel();
    this.alt = !!mods.alt;
    const ed = this.editor;
    const t = this.vp.yToTime(y);
    const hit = hitTest(ed.notes, x, y, this.vp);

    if (button === 2) {
      if (hit) ed.removeNotes([hit.id]);
      return false;
    }
    if (button !== 0) return false;

    const lane = this.vp.laneAt(x);
    if (lane === null) {
      if (x < this.vp.lanesX) {
        this.g = { kind: 'seek', t: Math.max(0, t) };
        this.onSeek(Math.max(0, Math.round(t)));
        return true;
      }
      return false;
    }

    if (hit) {
      const note = ed.getNote(hit.id)!;
      if (hit.part === 'tail' && !mods.shift && !mods.ctrl) {
        ed.selectOnly([hit.id]);
        this.g = { kind: 'resize', id: hit.id, endT: noteEnd(note) };
        return true;
      }
      let clickId: number | null = null;
      if (mods.shift || mods.ctrl) {
        // Toggle on release if the user does not drag; selecting now lets a drag move it at once.
        if (!ed.selection.has(hit.id)) ed.addToSelection([hit.id]);
        else clickId = hit.id;
      } else if (!ed.selection.has(hit.id)) {
        ed.selectOnly([hit.id]);
      } else {
        clickId = hit.id; // plain click on an already selected note → select only it on release
      }
      this.g = {
        kind: 'move', ids: [...ed.selection], anchorT: note.t, anchorLane: note.lane,
        t, lane, x0: x, y0: y, dragged: false, clickId,
      };
      this.clickMods = mods;
      return true;
    }

    if (mods.shift) {
      this.g = { kind: 'box', t0: t, t1: t, lane0: lane, lane1: lane, additive: !!mods.ctrl };
      return true;
    }
    this.g = { kind: 'create', lane, t0: t, t1: t, x0: x, y0: y, dragged: false };
    return true;
  }

  move(x: number, y: number): void {
    const g = this.g;
    if (!g) return;
    const t = this.vp.yToTime(y);
    switch (g.kind) {
      case 'create':
        g.t1 = t;
        if (Math.abs(y - g.y0) >= DRAG_THRESHOLD_PX) g.dragged = true;
        break;
      case 'move':
        g.t = t;
        g.lane = this.vp.laneAtClamped(x);
        if (Math.hypot(x - g.x0, y - g.y0) >= DRAG_THRESHOLD_PX) g.dragged = true;
        break;
      case 'resize':
        g.endT = t;
        break;
      case 'box':
        g.t1 = t;
        g.lane1 = this.vp.laneAtClamped(x);
        break;
      case 'seek':
        g.t = Math.max(0, t);
        this.onSeek(Math.max(0, Math.round(t)));
        break;
    }
  }

  /** Snapped (dt, dLane) for the move gesture in progress. */
  private moveDelta(g: Extract<Gesture, { kind: 'move' }>): { dt: number; dLane: number } {
    if (!g.dragged) return { dt: 0, dLane: 0 };
    const rawDt = g.t - this.vp.yToTime(g.y0);
    const dt = this.snap(g.anchorT + rawDt) - g.anchorT;
    return this.editor.clampMove(g.ids, dt, g.lane - g.anchorLane);
  }

  preview(): GesturePreview | null {
    const g = this.g;
    if (!g) return null;
    switch (g.kind) {
      case 'create': {
        const a = this.snap(Math.min(g.t0, g.t1));
        const b = this.snap(Math.max(g.t0, g.t1));
        const isHold = g.dragged && b - a >= CHART_RULES.minHoldDur;
        return isHold
          ? { kind: 'create', lane: g.lane, t: a, dur: b - a, isHold: true }
          : { kind: 'create', lane: g.lane, t: this.snap(g.t0), dur: 0, isHold: false };
      }
      case 'move': {
        const d = this.moveDelta(g);
        return { kind: 'move', ids: g.ids, ...d };
      }
      case 'resize':
        return { kind: 'resize', id: g.id, endT: this.snap(g.endT) };
      case 'box':
        return { kind: 'box', t0: Math.min(g.t0, g.t1), t1: Math.max(g.t0, g.t1), lane0: Math.min(g.lane0, g.lane1) as Lane, lane1: Math.max(g.lane0, g.lane1) as Lane };
      case 'seek':
        return null;
    }
  }

  up(x: number, y: number): void {
    const g = this.g;
    if (!g) return;
    this.move(x, y);
    const ed = this.editor;
    const prevSnap = ed.snapEnabled;
    if (this.alt) ed.snapEnabled = false;
    try {
      switch (g.kind) {
        case 'create': {
          const p = this.preview() as Extract<GesturePreview, { kind: 'create' }>;
          if (p.isHold) ed.addHold(p.t, p.t + p.dur, p.lane);
          else ed.addTap(p.t, p.lane);
          break;
        }
        case 'move': {
          const d = this.moveDelta(g);
          if (d.dt !== 0 || d.dLane !== 0) ed.moveNotes(g.ids, d.dt, d.dLane);
          else if (!g.dragged && g.clickId !== null) {
            if (this.clickMods.shift || this.clickMods.ctrl) ed.toggleSelected(g.clickId);
            else ed.selectOnly([g.clickId]);
          }
          break;
        }
        case 'resize':
          ed.resizeNote(g.id, g.endT);
          break;
        case 'box': {
          const p = this.preview() as Extract<GesturePreview, { kind: 'box' }>;
          const ids = notesInBox(ed.notes, p.t0, p.t1, p.lane0, p.lane1);
          if (g.additive) ed.addToSelection(ids); else ed.selectOnly(ids);
          break;
        }
        case 'seek':
          break;
      }
    } finally {
      ed.snapEnabled = prevSnap;
      this.g = null;
      this.alt = false;
    }
  }

  /** Abort the gesture without changing the document (Escape, pointer cancel). */
  cancel(): void {
    this.g = null;
    this.alt = false;
  }

  /** Ghost note for the hover position (where a click would add a tap), or null. */
  hover(x: number, y: number): { lane: Lane; t: number } | null {
    if (this.g) return null;
    const lane = this.vp.laneAt(x);
    if (lane === null) return null;
    if (hitTest(this.editor.notes, x, y, this.vp)) return null;
    return { lane, t: this.editor.snap(this.vp.yToTime(y)) };
  }
}
