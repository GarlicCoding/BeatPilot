// Beat grid & snapping for the chart editor. Pure functions, no DOM.
//
// The grid is anchored at `offsetMs` (beat 0) and spaced by the beat length `60000 / bpm`.
// A snap division is expressed as a note value: 4 = quarter notes (one line per beat),
// 8 = eighths, 16 = sixteenths, 12/24 = triplets. Bars are assumed to be 4 beats (4/4).

/** Snap divisions offered in the UI (note value denominators). */
export const SNAP_DIVISIONS = [4, 8, 12, 16, 24, 32] as const;
export type SnapDivision = (typeof SNAP_DIVISIONS)[number];

export const BEATS_PER_BAR = 4;

export interface GridSpec {
  bpm: number;
  offsetMs: number;
  /** Note-value denominator (4 = 1/4, 16 = 1/16, ...). */
  division: number;
}

export type GridLineKind = 'bar' | 'beat' | 'sub';

export interface GridLine {
  /** Exact (non-rounded) time in ms. */
  t: number;
  kind: GridLineKind;
  /** 1-based bar number (bars before the offset are <= 0). */
  bar: number;
  /** Grid index relative to the offset. */
  index: number;
}

export function beatMs(bpm: number): number {
  if (!(bpm > 0) || !Number.isFinite(bpm)) throw new RangeError(`invalid bpm: ${bpm}`);
  return 60000 / bpm;
}

/** Number of grid steps per beat for a division (1/4 → 1, 1/16 → 4, 1/12 → 3). */
export function stepsPerBeat(division: number): number {
  if (!(division >= 4) || !Number.isInteger(division)) throw new RangeError(`invalid division: ${division}`);
  return division / 4;
}

/** Grid step in ms (may be fractional). */
export function stepMs(g: GridSpec): number {
  return beatMs(g.bpm) / stepsPerBeat(g.division);
}

/**
 * Snap a time to the nearest grid line, rounded to an integer ms (charts store integer times).
 * Never returns a negative time: if the nearest line is before 0, the first line at/after 0 is used.
 */
export function snapTime(t: number, g: GridSpec): number {
  const s = stepMs(g);
  let k = Math.round((t - g.offsetMs) / s);
  if (g.offsetMs + k * s < -0.5) k = Math.ceil((0 - g.offsetMs) / s - 1e-9);
  return Math.max(0, Math.round(g.offsetMs + k * s));
}

/**
 * The next grid time strictly after (`dir = 1`) or before (`dir = -1`) `t`, as an integer ms.
 * Used for keyboard nudging. Clamped at 0.
 */
export function stepGrid(t: number, dir: 1 | -1, g: GridSpec): number {
  const s = stepMs(g);
  const pos = (t - g.offsetMs) / s;
  // Tolerance so an integer-rounded grid time counts as "on" its line.
  const eps = 0.5 / s + 1e-9;
  const k = dir > 0 ? Math.floor(pos + eps) + 1 : Math.ceil(pos - eps) - 1;
  return Math.max(0, Math.round(g.offsetMs + k * s));
}

/** True if `t` lies on the grid (within `tolMs`, default 1 ms to absorb integer rounding). */
export function isOnGrid(t: number, g: GridSpec, tolMs = 1): boolean {
  return Math.abs(snapTime(t, g) - t) <= tolMs;
}

/** Kind of the grid line with index `k` for the given division. */
export function lineKind(k: number, division: number): GridLineKind {
  const spb = stepsPerBeat(division);
  const mod = (a: number, b: number) => ((a % b) + b) % b;
  if (mod(k, spb * BEATS_PER_BAR) === 0) return 'bar';
  if (mod(k, spb) === 0) return 'beat';
  return 'sub';
}

/**
 * All grid lines with `fromMs <= t <= toMs` (and t >= 0). `maxLines` guards against huge outputs
 * when zoomed far out; the view should pick a coarser division before hitting it.
 */
export function gridLines(fromMs: number, toMs: number, g: GridSpec, maxLines = 5000): GridLine[] {
  const s = stepMs(g);
  const spb = stepsPerBeat(g.division);
  const lo = Math.max(fromMs, 0);
  const out: GridLine[] = [];
  if (toMs < lo) return out;
  const k0 = Math.ceil((lo - g.offsetMs) / s - 1e-9);
  const k1 = Math.floor((toMs - g.offsetMs) / s + 1e-9);
  for (let k = k0; k <= k1 && out.length < maxLines; k++) {
    out.push({
      t: g.offsetMs + k * s,
      kind: lineKind(k, g.division),
      bar: Math.floor(k / (spb * BEATS_PER_BAR)) + 1,
      index: k,
    });
  }
  return out;
}

/**
 * Finest division (from SNAP_DIVISIONS, never finer than `division`) whose lines are at least
 * `minPx` apart at `pxPerMs`. Falls back to whole beats / bars when zoomed far out.
 * Returns the division to draw, or 1 to mean "bars only".
 */
export function visibleDivision(division: number, bpm: number, pxPerMs: number, minPx = 6): number {
  const beat = beatMs(bpm) * pxPerMs;
  let d = division;
  while (d >= 4) {
    if (beat / stepsPerBeat(d) >= minPx) return d;
    if (d === 4) break;
    // Coarsen while staying aligned with the snap grid: halve if possible, else whole beats.
    const half = d / 2;
    d = Number.isInteger(half / 4) && half >= 4 ? half : 4;
  }
  return 1;
}

/** Human label for a division, e.g. 16 → "1/16". */
export function divisionLabel(division: number): string {
  return `1/${division}`;
}
