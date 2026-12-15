// ChartEditor: the editor's application model. Owns the document, undo history, selection and
// snapping, and exposes high-level editing operations used by the DOM view. Contains no DOM code,
// so every behaviour here is covered by unit tests.

import { CHART_RULES, ChartError, parseChart } from '../../core/chart';
import type { Chart, ChartMeta, Lane } from '../../core/types';
import {
  AddNotesCommand, RemoveNotesCommand, ReplaceDocCommand, SetMetaCommand, UpdateNotesCommand, type Command,
} from './commands';
import {
  LANES, chartToDoc, cloneMeta, cloneNote, defaultMeta, docToChart, looseChart, noteEnd, serializeChart,
  type EditorDoc, type EditorNote,
} from './doc';
import { snapTime, stepGrid, stepMs, type GridSpec } from './grid';
import { History } from './history';
import { validateDoc, type ValidationResult } from './validate';

export type ChangeKind = 'doc' | 'selection' | 'settings';
export type Listener = (kind: ChangeKind) => void;

export interface ImportResult {
  /** True if the file passed parseChart; false if it was loaded leniently and needs fixing. */
  valid: boolean;
  message: string;
}

export class ChartEditor {
  readonly doc: EditorDoc;
  readonly history: History;
  readonly selection = new Set<number>();
  /** Snap division (note value denominator: 4, 8, 12, 16, 24, 32). */
  division = 16;
  /** When false, times are only rounded to whole ms. */
  snapEnabled = true;
  private idSeq = 1;
  private listeners = new Set<Listener>();
  private cachedValidation: { version: number; result: ValidationResult } | null = null;

  constructor(chart?: Chart, now?: () => number) {
    this.doc = chart ? chartToDoc(chart, () => this.idSeq++) : { meta: defaultMeta(), notes: [] };
    this.history = new History(this.doc, 500, now);
  }

  // ------------------------------------------------------------------------------------------
  // Observation
  // ------------------------------------------------------------------------------------------

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(kind: ChangeKind): void {
    for (const fn of this.listeners) fn(kind);
  }

  private run(cmd: Command): void {
    this.history.execute(cmd);
    this.pruneSelection();
    this.emit('doc');
  }

  get notes(): readonly EditorNote[] { return this.doc.notes; }
  get meta(): ChartMeta { return this.doc.meta; }

  getNote(id: number): EditorNote | undefined {
    return this.doc.notes.find((n) => n.id === id);
  }

  // ------------------------------------------------------------------------------------------
  // Snapping
  // ------------------------------------------------------------------------------------------

  get grid(): GridSpec {
    return { bpm: this.doc.meta.bpm > 0 ? this.doc.meta.bpm : 120, offsetMs: this.doc.meta.offsetMs || 0, division: this.division };
  }

  setDivision(d: number): void {
    this.division = d;
    this.emit('settings');
  }

  setSnapEnabled(on: boolean): void {
    this.snapEnabled = on;
    this.emit('settings');
  }

  snap(t: number): number {
    return this.snapEnabled ? snapTime(t, this.grid) : Math.max(0, Math.round(t));
  }

  /** One grid step (ms), or 10 ms when snapping is off. */
  get step(): number {
    return this.snapEnabled ? stepMs(this.grid) : 10;
  }

  // ------------------------------------------------------------------------------------------
  // Note editing
  // ------------------------------------------------------------------------------------------

  private newId(): number { return this.idSeq++; }

  /** Note in `lane` whose span contains time t (within `tolMs`), if any. */
  noteAt(t: number, lane: Lane, tolMs = 0): EditorNote | undefined {
    return this.doc.notes.find((n) => n.lane === lane && t >= n.t - tolMs && t <= noteEnd(n) + tolMs);
  }

  /** Add a tap at (snapped) time t. Returns its id, or null if a note already occupies that spot. */
  addTap(t: number, lane: Lane): number | null {
    const st = this.snap(t);
    if (this.noteAt(st, lane)) return null;
    const id = this.newId();
    this.run(new AddNotesCommand([{ id, t: st, lane, type: 'tap' }]));
    this.selectOnly([id]);
    return id;
  }

  /**
   * Add a hold spanning t0..t1 (either order, both snapped). If the snapped span is shorter than
   * the minimum hold duration, a tap is placed at the start instead.
   */
  addHold(t0: number, t1: number, lane: Lane): number | null {
    const a = this.snap(Math.min(t0, t1));
    const b = this.snap(Math.max(t0, t1));
    if (b - a < CHART_RULES.minHoldDur) return this.addTap(a, lane);
    if (this.noteAt(a, lane)) return null;
    const id = this.newId();
    this.run(new AddNotesCommand([{ id, t: a, lane, type: 'hold', dur: b - a }]));
    this.selectOnly([id]);
    return id;
  }

  removeNotes(ids: Iterable<number>): number {
    const existing = new Set(this.doc.notes.map((n) => n.id));
    const list = [...ids].filter((id) => existing.has(id));
    if (list.length === 0) return 0;
    this.run(new RemoveNotesCommand(list));
    return list.length;
  }

  deleteSelection(): number {
    return this.removeNotes(this.selection);
  }

  /**
   * Clamp a (dt, dLane) move of the given notes so all stay at t >= 0 and inside the lanes.
   */
  clampMove(ids: Iterable<number>, dt: number, dLane: number): { dt: number; dLane: number } {
    const notes = [...ids].map((id) => this.getNote(id)).filter((n): n is EditorNote => !!n);
    if (notes.length === 0) return { dt: 0, dLane: 0 };
    const minT = Math.min(...notes.map((n) => n.t));
    const minL = Math.min(...notes.map((n) => n.lane));
    const maxL = Math.max(...notes.map((n) => n.lane));
    return {
      dt: Math.max(dt, -minT),
      dLane: Math.min(Math.max(dLane, -minL), LANES - 1 - maxL),
    };
  }

  /**
   * Move notes by a time and lane offset as one undo step. The time offset is applied as-is
   * (callers snap it, see `snappedDelta`). Returns false if nothing moved.
   */
  moveNotes(ids: Iterable<number>, dt: number, dLane: number): boolean {
    const idList = [...ids];
    const c = this.clampMove(idList, Math.round(dt), Math.round(dLane));
    if (c.dt === 0 && c.dLane === 0) return false;
    const after = idList
      .map((id) => this.getNote(id))
      .filter((n): n is EditorNote => !!n)
      .map((n) => ({ ...cloneNote(n), t: n.t + c.dt, lane: (n.lane + c.dLane) as Lane }));
    this.run(new UpdateNotesCommand(after, after.length === 1 ? 'Move note' : `Move ${after.length} notes`));
    return true;
  }

  moveSelection(dt: number, dLane: number): boolean {
    return this.moveNotes(this.selection, dt, dLane);
  }

  /** Time offset that lands `anchorT + rawDt` on the grid. */
  snappedDelta(anchorT: number, rawDt: number): number {
    return this.snap(anchorT + rawDt) - anchorT;
  }

  /** Keyboard nudge: move the selection one grid step later (+1) or earlier (-1). */
  nudgeSelection(dir: 1 | -1): boolean {
    const sel = this.selectedNotes();
    if (sel.length === 0) return false;
    const anchor = sel.reduce((a, b) => (b.t < a.t ? b : a));
    const target = this.snapEnabled ? stepGrid(anchor.t, dir, this.grid) : anchor.t + dir * 10;
    return this.moveSelection(target - anchor.t, 0);
  }

  /** Change a hold's end time (snapped). Taps become holds when stretched past the minimum. */
  resizeNote(id: number, endT: number): boolean {
    const n = this.getNote(id);
    if (!n) return false;
    const dur = this.snap(endT) - n.t;
    let after: EditorNote;
    if (dur >= CHART_RULES.minHoldDur) after = { id, t: n.t, lane: n.lane, type: 'hold', dur };
    else after = { id, t: n.t, lane: n.lane, type: 'tap' };
    if (after.type === n.type && after.dur === n.dur) return false;
    this.run(new UpdateNotesCommand([after], 'Resize hold'));
    return true;
  }

  /** Toggle selected notes between tap and hold (holds get one beat by default). */
  toggleTypeOfSelection(): boolean {
    const sel = this.selectedNotes();
    if (sel.length === 0) return false;
    const beat = Math.max(CHART_RULES.minHoldDur, Math.round(60000 / this.grid.bpm));
    const after = sel.map((n): EditorNote =>
      n.type === 'hold' ? { id: n.id, t: n.t, lane: n.lane, type: 'tap' } : { id: n.id, t: n.t, lane: n.lane, type: 'hold', dur: beat },
    );
    this.run(new UpdateNotesCommand(after, 'Toggle tap/hold'));
    return true;
  }

  /** Mirror selected notes horizontally (lane i -> 3 - i). */
  mirrorSelection(): boolean {
    const sel = this.selectedNotes();
    if (sel.length === 0) return false;
    const after = sel.map((n) => ({ ...cloneNote(n), lane: (LANES - 1 - n.lane) as Lane }));
    this.run(new UpdateNotesCommand(after, 'Mirror'));
    return true;
  }

  /** Re-snap selected notes (start and end) to the current grid. */
  quantizeSelection(): boolean {
    const sel = this.selectedNotes();
    const after: EditorNote[] = [];
    for (const n of sel) {
      const t = this.snap(n.t);
      if (n.type === 'hold') {
        const dur = Math.max(CHART_RULES.minHoldDur, this.snap(noteEnd(n)) - t);
        if (t !== n.t || dur !== n.dur) after.push({ ...n, t, dur });
      } else if (t !== n.t) after.push({ ...n, t });
    }
    if (after.length === 0) return false;
    this.run(new UpdateNotesCommand(after, 'Quantize'));
    return true;
  }

  // ------------------------------------------------------------------------------------------
  // Clipboard (internal; notes stored relative to the earliest copied note)
  // ------------------------------------------------------------------------------------------

  private clipboard: EditorNote[] = [];

  get hasClipboard(): boolean { return this.clipboard.length > 0; }

  /** Copy the selection. Returns the number of notes copied. */
  copySelection(): number {
    const sel = this.selectedNotes();
    if (sel.length === 0) return 0;
    const t0 = Math.min(...sel.map((n) => n.t));
    this.clipboard = sel.map((n) => ({ ...cloneNote(n), t: n.t - t0 }));
    return sel.length;
  }

  /** Paste the clipboard with its first note at (snapped) time t; selects the pasted notes. */
  paste(t: number): number[] {
    if (this.clipboard.length === 0) return [];
    const at = this.snap(t);
    const notes = this.clipboard.map((n) => ({ ...cloneNote(n), id: this.newId(), t: n.t + at }));
    this.run(new AddNotesCommand(notes, notes.length === 1 ? 'Paste note' : `Paste ${notes.length} notes`));
    const ids = notes.map((n) => n.id);
    this.selectOnly(ids);
    return ids;
  }

  /** Copy the selection and paste it right after its end (next grid line after the last note). */
  duplicateSelection(): number[] {
    const sel = this.selectedNotes();
    if (sel.length === 0) return [];
    const start = Math.min(...sel.map((n) => n.t));
    const end = Math.max(...sel.map(noteEnd));
    const span = end - start;
    const step = this.snapEnabled ? stepMs(this.grid) : 10;
    // Shift by the selection span rounded up to whole grid steps (at least one step).
    const shift = Math.max(1, Math.ceil((span + CHART_RULES.laneGapMs) / step)) * step;
    this.copySelection();
    return this.paste(start + shift);
  }

  // ------------------------------------------------------------------------------------------
  // Meta
  // ------------------------------------------------------------------------------------------

  /** Update metadata fields; consecutive edits of the same field merge into one undo step. */
  setMeta(patch: Partial<Omit<ChartMeta, 'audio'>> & { seed?: number; style?: string }, field?: string): void {
    const m = cloneMeta(this.doc.meta);
    const { seed, style, ...rest } = patch;
    Object.assign(m, rest);
    if (seed !== undefined || style !== undefined) {
      const a = m.audio.type === 'synth' ? m.audio : { type: 'synth' as const, seed: 1, style: 'electro' };
      m.audio = { type: 'synth', seed: seed ?? a.seed, style: style ?? a.style };
    }
    this.run(new SetMetaCommand(m, field ?? Object.keys(patch).join(',')));
  }

  // ------------------------------------------------------------------------------------------
  // Selection
  // ------------------------------------------------------------------------------------------

  selectedNotes(): EditorNote[] {
    return this.doc.notes.filter((n) => this.selection.has(n.id));
  }

  selectOnly(ids: Iterable<number>): void {
    this.selection.clear();
    for (const id of ids) this.selection.add(id);
    this.pruneSelection();
    this.emit('selection');
  }

  addToSelection(ids: Iterable<number>): void {
    for (const id of ids) this.selection.add(id);
    this.pruneSelection();
    this.emit('selection');
  }

  toggleSelected(id: number): void {
    if (this.selection.has(id)) this.selection.delete(id); else this.selection.add(id);
    this.pruneSelection();
    this.emit('selection');
  }

  selectAll(): void {
    this.selectOnly(this.doc.notes.map((n) => n.id));
  }

  clearSelection(): void {
    if (this.selection.size === 0) return;
    this.selection.clear();
    this.emit('selection');
  }

  private pruneSelection(): void {
    const ids = new Set(this.doc.notes.map((n) => n.id));
    for (const id of [...this.selection]) if (!ids.has(id)) this.selection.delete(id);
  }

  // ------------------------------------------------------------------------------------------
  // Undo / redo
  // ------------------------------------------------------------------------------------------

  undo(): boolean {
    const c = this.history.undo();
    if (c) { this.pruneSelection(); this.emit('doc'); }
    return c !== null;
  }

  redo(): boolean {
    const c = this.history.redo();
    if (c) { this.pruneSelection(); this.emit('doc'); }
    return c !== null;
  }

  // ------------------------------------------------------------------------------------------
  // Validation & serialization
  // ------------------------------------------------------------------------------------------

  /** Validation result, cached per document version. */
  validate(): ValidationResult {
    const v = this.history.version;
    if (!this.cachedValidation || this.cachedValidation.version !== v) {
      this.cachedValidation = { version: v, result: validateDoc(this.doc) };
    }
    return this.cachedValidation.result;
  }

  /** Chart in canonical form (may be invalid; check `validate()`). */
  toChart(): Chart {
    return docToChart(this.doc);
  }

  /** Validated chart JSON; throws ChartError if the chart is invalid. */
  exportJson(): string {
    return serializeChart(parseChart(this.toChart()));
  }

  /** Replace the document (undoable). */
  loadChart(chart: Chart, label = 'Load chart'): void {
    const doc = chartToDoc(chart, () => this.newId());
    this.selection.clear();
    this.run(new ReplaceDocCommand(doc, label));
  }

  newChart(): void {
    this.loadChart({ version: 1, meta: defaultMeta(), notes: [] }, 'New chart');
  }

  /**
   * Import chart JSON text. Valid charts load as-is (auto-sorted). Charts that fail validation but
   * look like charts are loaded leniently so they can be fixed here. Throws ChartError if the
   * text is not JSON or not chart-shaped at all.
   */
  importJson(text: string): ImportResult {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new ChartError(`not valid JSON: ${(e as Error).message}`);
    }
    try {
      const chart = parseChart(json, { autoSort: true });
      this.loadChart(chart, 'Import chart');
      return { valid: true, message: `Imported "${chart.meta.title}" (${chart.notes.length} notes).` };
    } catch (e) {
      if (!(e instanceof ChartError)) throw e;
      const loose = looseChart(json);
      if (!loose) throw new ChartError(`not a BeatPilot chart: ${e.message}`);
      this.loadChart(loose.chart, 'Import chart');
      const dropped = loose.dropped ? ` ${loose.dropped} unreadable note(s) dropped.` : '';
      return { valid: false, message: `Imported with problems (${e.message}). Fix them below.${dropped}` };
    }
  }
}
