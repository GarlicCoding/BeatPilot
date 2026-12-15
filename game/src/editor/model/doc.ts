// Editor document model and (de)serialization. Pure, no DOM.
//
// The editor works on `EditorNote`s: chart notes plus a stable numeric `id`, so selections and
// undo/redo can refer to notes even while they are moved/re-sorted. `docToChart` strips ids and
// produces a chart in canonical SPEC §2 order; `parseChart` remains the authority on validity.

import type { Chart, ChartMeta, Lane, Note, NoteType } from '../../core/types';

export const LANES = 4;

export interface EditorNote {
  id: number;
  t: number;
  lane: Lane;
  type: NoteType;
  /** Hold duration (ms); only for holds. */
  dur?: number;
}

export interface EditorDoc {
  meta: ChartMeta;
  /** Always kept sorted by (t, lane, id). */
  notes: EditorNote[];
}

export const SYNTH_STYLES_FALLBACK = ['electro', 'chill', 'chiptune', 'funk'] as const;

export function defaultMeta(): ChartMeta {
  return {
    id: 'my-chart',
    title: 'Untitled',
    artist: 'Unknown',
    bpm: 120,
    offsetMs: 0,
    level: 5,
    lengthMs: 60000,
    audio: { type: 'synth', seed: 1, style: 'electro' },
  };
}

export function cloneMeta(m: ChartMeta): ChartMeta {
  return { ...m, audio: { ...m.audio } };
}

export function cloneNote(n: EditorNote): EditorNote {
  return n.type === 'hold' ? { id: n.id, t: n.t, lane: n.lane, type: 'hold', dur: n.dur } : { id: n.id, t: n.t, lane: n.lane, type: 'tap' };
}

export function compareEditorNotes(a: EditorNote, b: EditorNote): number {
  return a.t - b.t || a.lane - b.lane || a.id - b.id;
}

export function sortNotes(notes: EditorNote[]): EditorNote[] {
  return notes.sort(compareEditorNotes);
}

/** End time of a note (t + dur for holds, t for taps). */
export function noteEnd(n: { t: number; dur?: number; type: NoteType }): number {
  return n.t + (n.type === 'hold' ? (n.dur ?? 0) : 0);
}

/** Convert to a canonical chart: integer times, sorted by (t, lane), ids stripped. */
export function docToChart(doc: EditorDoc): Chart {
  const notes: Note[] = [...doc.notes].sort(compareEditorNotes).map((n) =>
    n.type === 'hold'
      ? { t: Math.round(n.t), lane: n.lane, type: 'hold', dur: Math.round(n.dur ?? 0) }
      : { t: Math.round(n.t), lane: n.lane, type: 'tap' },
  );
  return { version: 1, meta: cloneMeta(doc.meta), notes };
}

/** Build a doc from a chart, assigning ids from `nextId` upward. */
export function chartToDoc(chart: Chart, nextId: () => number): EditorDoc {
  const notes = chart.notes.map((n): EditorNote =>
    n.type === 'hold'
      ? { id: nextId(), t: n.t, lane: n.lane, type: 'hold', dur: n.dur ?? 0 }
      : { id: nextId(), t: n.t, lane: n.lane, type: 'tap' },
  );
  return { meta: cloneMeta(chart.meta), notes: sortNotes(notes) };
}

/**
 * Serialize a chart the way built-in chart files look: pretty meta, one note per line.
 * The output is valid JSON and round-trips through JSON.parse.
 */
export function serializeChart(chart: Chart): string {
  const meta = JSON.stringify(chart.meta, null, 2).replace(/\n/g, '\n  ');
  const notes = chart.notes.map((n) => `    ${JSON.stringify(n)}`).join(',\n');
  return `{\n  "version": ${chart.version},\n  "meta": ${meta},\n  "notes": [\n${notes}\n  ]\n}\n`;
}

/** Make a chart id slug from a title ("Neon Drive!" → "neon-drive"). */
export function slugify(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'my-chart';
}

/** File name for an exported chart. */
export function chartFileName(meta: ChartMeta): string {
  return `${slugify(meta.id || meta.title)}.json`;
}

// ---------------------------------------------------------------------------------------------
// Lenient reading (drafts and broken files): never throws on bad fields, coerces what it can.
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d: string): string => (typeof v === 'string' ? v : d);

/**
 * Best-effort conversion of arbitrary JSON into a chart-shaped object, without validation of
 * cross-note rules (overlaps etc.). Used to restore drafts that may be work-in-progress and to
 * import files that `parseChart` rejects, so the user can fix them in the editor.
 * Returns `null` if the value does not look like a chart at all.
 */
export function looseChart(json: unknown): { chart: Chart; dropped: number } | null {
  if (!isObj(json)) return null;
  if (!isObj(json.meta) && !Array.isArray(json.notes)) return null;
  const d = defaultMeta();
  const m = isObj(json.meta) ? json.meta : {};
  const a = isObj(m.audio) ? m.audio : {};
  const audio: ChartMeta['audio'] =
    a.type === 'file' && typeof a.src === 'string'
      ? { type: 'file', src: a.src }
      : { type: 'synth', seed: Math.round(num(a.seed, 1)), style: str(a.style, 'electro') };
  const meta: ChartMeta = {
    id: str(m.id, d.id),
    title: str(m.title, d.title),
    artist: str(m.artist, d.artist),
    bpm: num(m.bpm, d.bpm) > 0 ? num(m.bpm, d.bpm) : d.bpm,
    offsetMs: num(m.offsetMs, d.offsetMs),
    level: num(m.level, d.level),
    lengthMs: num(m.lengthMs, d.lengthMs),
    audio,
  };
  const notes: Note[] = [];
  let dropped = 0;
  for (const v of Array.isArray(json.notes) ? json.notes : []) {
    if (!isObj(v)) { dropped++; continue; }
    const t = v.t, lane = v.lane;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) { dropped++; continue; }
    if (typeof lane !== 'number' || !Number.isInteger(lane) || lane < 0 || lane >= LANES) { dropped++; continue; }
    if (v.type === 'hold') {
      notes.push({ t: Math.round(t), lane: lane as Lane, type: 'hold', dur: Math.round(num(v.dur, 0)) });
    } else if (v.type === 'tap' || v.type === undefined) {
      notes.push({ t: Math.round(t), lane: lane as Lane, type: 'tap' });
    } else {
      dropped++;
    }
  }
  notes.sort((x, y) => x.t - y.t || x.lane - y.lane);
  return { chart: { version: 1, meta, notes }, dropped };
}
