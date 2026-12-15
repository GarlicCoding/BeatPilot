// Chart parsing, validation and loading (SPEC §2, schema: spec/chart.schema.json).
//
// `parseChart` is the single gate through which every chart enters the game: it accepts untrusted
// JSON (fetched file, user upload) and either returns a fully typed, normalized `Chart` or throws a
// `ChartError` whose message points at the offending field (e.g. `notes[12].dur: ...`).
// The Python side (`beatpilot/chart.py::validate_chart`) enforces exactly the same rules; the shared
// fixtures in spec/chart_cases/ are run by both chartCases.test.ts and ai/tests/test_chart_cases.py.

import type { Chart, ChartMeta, Lane, Note } from './types';

/**
 * Chart-related constants mirrored from spec/rules.json. They are inlined (rather than importing
 * the JSON from outside the Vite root) so the dev server never needs filesystem access above
 * `game/`; chart.test.ts asserts they stay identical to spec/rules.json.
 */
export const CHART_RULES = {
  lanes: 4,
  minHoldDur: 100,
  laneGapMs: 60,
} as const;

/** Chart format version understood by this build. */
export const CHART_VERSION = 1;

/** Thrown for any malformed chart. `path` is a JSON-ish location such as `notes[3].lane`. */
export class ChartError extends Error {
  readonly path: string | null;
  constructor(message: string, path: string | null = null) {
    super(path ? `${path}: ${message}` : message);
    this.name = 'ChartError';
    this.path = path;
  }
}

export interface ParseChartOptions {
  /**
   * When true, notes are sorted by (t, lane) before validation instead of rejecting unsorted
   * input. Defaults to false: built-in charts must already be sorted (SPEC §2).
   */
  autoSort?: boolean;
}

/** Entry of `charts/index.json`, with `url` resolved against the app base URL. */
export interface BuiltinChartInfo {
  id: string;
  title: string;
  level: number;
  bpm: number;
  url: string;
}

// ---------------------------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  if (typeof v === 'string') return `string ${JSON.stringify(v.length > 40 ? v.slice(0, 40) + '…' : v)}`;
  if (typeof v === 'number') return `number ${v}`;
  return typeof v;
}

function requireObject(v: unknown, path: string): Obj {
  if (!isObject(v)) throw new ChartError(`expected an object, got ${describe(v)}`, path);
  return v;
}

function requireString(o: Obj, key: string, path: string, allowEmpty = false): string {
  const v = o[key];
  if (typeof v !== 'string') throw new ChartError(`expected a string, got ${describe(v)}`, `${path}.${key}`);
  if (!allowEmpty && v.trim() === '') throw new ChartError('must not be empty', `${path}.${key}`);
  return v;
}

function requireNumber(
  o: Obj,
  key: string,
  path: string,
  opts: { integer?: boolean; min?: number; max?: number; exclusiveMin?: number } = {},
): number {
  const p = `${path}.${key}`;
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new ChartError(`expected a finite number, got ${describe(v)}`, p);
  }
  if (opts.integer && !Number.isInteger(v)) throw new ChartError(`expected an integer, got ${v}`, p);
  if (opts.min !== undefined && v < opts.min) throw new ChartError(`must be >= ${opts.min}, got ${v}`, p);
  if (opts.max !== undefined && v > opts.max) throw new ChartError(`must be <= ${opts.max}, got ${v}`, p);
  if (opts.exclusiveMin !== undefined && v <= opts.exclusiveMin) {
    throw new ChartError(`must be > ${opts.exclusiveMin}, got ${v}`, p);
  }
  return v;
}

/** Chart ids double as file names and URL segments, so keep them slug-like. */
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

function parseAudio(v: unknown, path: string): ChartMeta['audio'] {
  const a = requireObject(v, path);
  if (a.type === 'synth') {
    return {
      type: 'synth',
      seed: requireNumber(a, 'seed', path, { integer: true }),
      style: requireString(a, 'style', path),
    };
  }
  if (a.type === 'file') {
    return { type: 'file', src: requireString(a, 'src', path) };
  }
  throw new ChartError(`expected "synth" or "file", got ${describe(a.type)}`, `${path}.type`);
}

function parseMeta(v: unknown): ChartMeta {
  const path = 'meta';
  const m = requireObject(v, path);
  const id = requireString(m, 'id', path);
  if (!ID_PATTERN.test(id)) {
    throw new ChartError(
      `must be a lowercase slug (a-z, 0-9, "-", "_"), got ${JSON.stringify(id)}`,
      `${path}.id`,
    );
  }
  return {
    id,
    title: requireString(m, 'title', path),
    artist: requireString(m, 'artist', path),
    bpm: requireNumber(m, 'bpm', path, { exclusiveMin: 0, max: 1000 }),
    offsetMs: requireNumber(m, 'offsetMs', path),
    level: requireNumber(m, 'level', path, { integer: true, min: 1, max: 20 }),
    lengthMs: requireNumber(m, 'lengthMs', path, { integer: true, exclusiveMin: 0 }),
    audio: parseAudio(m.audio, `${path}.audio`),
  };
}

function parseNote(v: unknown, path: string): Note {
  const n = requireObject(v, path);
  const t = requireNumber(n, 't', path, { integer: true, min: 0 });
  const lane = requireNumber(n, 'lane', path, { integer: true, min: 0, max: CHART_RULES.lanes - 1 }) as Lane;
  const type = n.type;
  if (type !== 'tap' && type !== 'hold') {
    throw new ChartError(`expected "tap" or "hold", got ${describe(type)}`, `${path}.type`);
  }
  if (type === 'hold') {
    if (n.dur === undefined) throw new ChartError('hold notes require "dur"', `${path}.dur`);
    const dur = requireNumber(n, 'dur', path, { integer: true });
    if (dur < CHART_RULES.minHoldDur) {
      throw new ChartError(`hold duration must be >= ${CHART_RULES.minHoldDur} ms, got ${dur}`, `${path}.dur`);
    }
    return { t, lane, type: 'hold', dur };
  }
  // Taps carry no duration. `dur: 0` is tolerated (some serializers emit a default) and dropped.
  if (n.dur !== undefined && n.dur !== 0) {
    throw new ChartError(`tap notes must not have a duration, got ${describe(n.dur)}`, `${path}.dur`);
  }
  return { t, lane, type: 'tap' };
}

function compareNotes(a: Note, b: Note): number {
  return a.t - b.t || a.lane - b.lane;
}

/**
 * Validate an untrusted value against SPEC §2 and return a normalized `Chart`.
 * Unknown extra fields are ignored and not copied into the result.
 * @throws ChartError describing the first problem found.
 */
export function parseChart(json: unknown, options: ParseChartOptions = {}): Chart {
  const root = requireObject(json, '(root)');
  if (root.version !== CHART_VERSION) {
    throw new ChartError(`unsupported chart version ${describe(root.version)} (expected ${CHART_VERSION})`, 'version');
  }
  const meta = parseMeta(root.meta);

  if (!Array.isArray(root.notes)) throw new ChartError(`expected an array, got ${describe(root.notes)}`, 'notes');
  if (root.notes.length === 0) throw new ChartError('chart has no notes', 'notes');
  const notes = root.notes.map((n, i) => parseNote(n, `notes[${i}]`));

  if (options.autoSort) {
    notes.sort(compareNotes); // Array#sort is stable, so identical notes keep input order.
  } else {
    for (let i = 1; i < notes.length; i++) {
      if (compareNotes(notes[i - 1], notes[i]) > 0) {
        const a = notes[i - 1];
        const b = notes[i];
        throw new ChartError(
          `notes must be sorted by t then lane: (t=${b.t}, lane=${b.lane}) comes after ` +
            `(t=${a.t}, lane=${a.lane}) at notes[${i - 1}]`,
          `notes[${i}]`,
        );
      }
    }
  }

  // Same-lane spacing: next.t must be strictly greater than prev.t + (dur||0) + laneGapMs.
  const lastInLane: (Note | undefined)[] = new Array(CHART_RULES.lanes);
  const lastIndex: number[] = new Array(CHART_RULES.lanes).fill(-1);
  notes.forEach((note, i) => {
    const prev = lastInLane[note.lane];
    if (prev) {
      const minT = prev.t + (prev.dur ?? 0) + CHART_RULES.laneGapMs;
      if (note.t <= minT) {
        const what = prev.type === 'hold' ? `hold ending at ${prev.t + (prev.dur ?? 0)}` : `tap at ${prev.t}`;
        throw new ChartError(
          `overlaps notes[${lastIndex[note.lane]}] in lane ${note.lane} (${what}); ` +
            `t must be > ${minT} (gap ${CHART_RULES.laneGapMs} ms), got ${note.t}`,
          `notes[${i}]`,
        );
      }
    }
    lastInLane[note.lane] = note;
    lastIndex[note.lane] = i;
  });

  return { version: CHART_VERSION, meta, notes };
}

// ---------------------------------------------------------------------------------------------
// Derived values
// ---------------------------------------------------------------------------------------------

/** Total judgments N = taps + 2 * holds (SPEC §3). */
export function chartTotalJudgments(c: Chart): number {
  let n = 0;
  for (const note of c.notes) n += note.type === 'hold' ? 2 : 1;
  return n;
}

/** Song duration: `meta.lengthMs`, extended if any note (incl. hold tail) ends later. */
export function chartDurationMs(c: Chart): number {
  let end = c.meta.lengthMs;
  for (const note of c.notes) end = Math.max(end, note.t + (note.dur ?? 0));
  return end;
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

/** App base URL (Vite `BASE_URL`, e.g. "/BeatPilot/" on GitHub Pages), defaulting to "./". */
export function appBaseUrl(): string {
  const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env;
  const base = env?.BASE_URL || './';
  return base.endsWith('/') ? base : `${base}/`;
}

/** Join a relative chart path onto a base; absolute URLs and root paths are returned unchanged. */
export function resolveChartUrl(url: string, base: string = appBaseUrl()): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('/')) return url;
  const b = base.endsWith('/') ? base : `${base}/`;
  return b + url.replace(/^\.\//, '');
}

async function fetchJson(url: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new ChartError(`failed to fetch ${url}: ${(e as Error).message ?? String(e)}`);
  }
  if (!res.ok) throw new ChartError(`failed to fetch ${url}: HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new ChartError(`${url} is not valid JSON`);
  }
}

/** Fetch and validate a chart. Validation errors are prefixed with the URL. */
export async function loadChart(url: string): Promise<Chart> {
  const json = await fetchJson(url);
  try {
    return parseChart(json);
  } catch (e) {
    if (e instanceof ChartError) throw new ChartError(`${url}: ${e.message}`, null);
    throw e;
  }
}

/**
 * Read `charts/index.json` (relative to the app base URL) and return its entries with
 * resolved `url`s, sorted by level then title.
 */
export async function listBuiltinCharts(base: string = appBaseUrl()): Promise<BuiltinChartInfo[]> {
  const indexUrl = resolveChartUrl('charts/index.json', base);
  const json = await fetchJson(indexUrl);
  if (!Array.isArray(json)) throw new ChartError(`${indexUrl}: expected an array, got ${describe(json)}`);
  const list = json.map((v, i): BuiltinChartInfo => {
    const path = `index[${i}]`;
    const e = requireObject(v, path);
    return {
      id: requireString(e, 'id', path),
      title: requireString(e, 'title', path),
      level: requireNumber(e, 'level', path),
      bpm: requireNumber(e, 'bpm', path),
      url: resolveChartUrl(requireString(e, 'url', path), base),
    };
  });
  return list.sort((a, b) => a.level - b.level || a.title.localeCompare(b.title));
}
