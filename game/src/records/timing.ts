// Timing analysis from judgment deltas (SPEC §3: delta = pressTime - note.t, negative = early).
//
// Deltas come from JudgmentEvent.delta (head presses; null for auto-misses and tails) or directly
// from the engine's NoteState.headDelta after the song. Input timestamps are already corrected by
// Settings.offsetMs (the clock subtracts it), so these deltas are *residual* errors: a consistent
// positive mean means the player still hits late and offsetMs should grow by that amount.

import rules from '../../../spec/rules.json';
import type { JudgmentEvent, NoteState } from '../core/types';

/** Largest |delta| a press can have and still be judged (GOOD window). */
export const MAX_JUDGED_DELTA_MS: number = rules.windows.GOOD;
/** Settings.offsetMs limits (mirrors SETTINGS_LIMITS in settings.ts). */
export const OFFSET_LIMIT_MS = 300;

/** Non-null head deltas from judgment events, in event order. */
export function deltasFromEvents(events: readonly JudgmentEvent[]): number[] {
  const out: number[] = [];
  for (const e of events) {
    if (e.part === 'head' && typeof e.delta === 'number' && Number.isFinite(e.delta)) out.push(e.delta);
  }
  return out;
}

/** Non-null head deltas from engine note states (e.g. `engine.notes` after the song), in note order. */
export function deltasFromNotes(notes: readonly NoteState[]): number[] {
  const out: number[] = [];
  for (const n of notes) if (typeof n.headDelta === 'number' && Number.isFinite(n.headDelta)) out.push(n.headDelta);
  return out;
}

/**
 * Incremental collector for the game loop: push every batch of events returned by
 * engine.input()/update(); read `deltas` at the result screen.
 */
export class TimingCollector {
  private readonly _deltas: number[] = [];
  push(events: readonly JudgmentEvent[]): void {
    for (const d of deltasFromEvents(events)) this._deltas.push(d);
  }
  get deltas(): readonly number[] {
    return this._deltas;
  }
  reset(): void {
    this._deltas.length = 0;
  }
}

export interface TimingStats {
  count: number;
  /** Arithmetic mean (ms). 0 when count = 0. */
  mean: number;
  median: number;
  /** Population standard deviation (ms). */
  std: number;
  min: number;
  max: number;
  /** Percentages 0..100 of deltas < -tolerance, |delta| ≤ tolerance, > tolerance. */
  earlyPct: number;
  onTimePct: number;
  latePct: number;
  /**
   * Recommended change to Settings.offsetMs (integer ms; add it to the current value).
   * 0 when there are too few samples or the bias is below `minAdjustMs`.
   */
  suggestedOffsetAdjustMs: number;
  /** Whether enough samples were available for the suggestion to be meaningful. */
  reliable: boolean;
}

export interface TimingOptions {
  /** |delta| ≤ tolerance counts as "on time" for the early/late split. Default 5 ms. */
  toleranceMs?: number;
  /** Minimum sample count for a non-zero offset suggestion. Default 20. */
  minSamples?: number;
  /** Ignore biases smaller than this (ms). Default 5. */
  minAdjustMs?: number;
}

function median(sorted: readonly number[]): number {
  const n = sorted.length;
  if (!n) return 0;
  const m = n >> 1;
  return n % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/** Round half away from zero (so +2.5 → 3 and -2.5 → -3, symmetric for early/late). */
function roundSym(x: number): number {
  return Math.sign(x) * Math.floor(Math.abs(x) + 0.5);
}

export function analyzeTiming(deltas: readonly number[], opts: TimingOptions = {}): TimingStats {
  const tol = Math.max(0, opts.toleranceMs ?? 5);
  const minSamples = Math.max(1, opts.minSamples ?? 20);
  const minAdjust = Math.max(0, opts.minAdjustMs ?? 5);
  const xs = deltas.filter((d) => typeof d === 'number' && Number.isFinite(d));
  const n = xs.length;
  if (!n) {
    return {
      count: 0, mean: 0, median: 0, std: 0, min: 0, max: 0,
      earlyPct: 0, onTimePct: 0, latePct: 0, suggestedOffsetAdjustMs: 0, reliable: false,
    };
  }
  const sorted = [...xs].sort((a, b) => a - b);
  let sum = 0;
  let early = 0;
  let late = 0;
  for (const d of xs) {
    sum += d;
    if (d < -tol) early++;
    else if (d > tol) late++;
  }
  const mean = sum / n;
  let sq = 0;
  for (const d of xs) sq += (d - mean) * (d - mean);
  const med = median(sorted);
  const reliable = n >= minSamples;
  // The median is robust against the occasional wild GOOD; blend with the mean so a skewed but
  // consistent bias still shows up. Then clamp so the resulting offset stays in settings' range.
  const centre = (med + mean) / 2;
  let adjust = reliable && Math.abs(centre) >= minAdjust ? roundSym(centre) : 0;
  adjust = Math.max(-2 * OFFSET_LIMIT_MS, Math.min(2 * OFFSET_LIMIT_MS, adjust));
  return {
    count: n,
    mean,
    median: med,
    std: Math.sqrt(sq / n),
    min: sorted[0],
    max: sorted[n - 1],
    earlyPct: (100 * early) / n,
    onTimePct: (100 * (n - early - late)) / n,
    latePct: (100 * late) / n,
    suggestedOffsetAdjustMs: adjust === 0 ? 0 : adjust, // normalise -0
    reliable,
  };
}

/** Apply a suggestion to the current Settings.offsetMs, clamped to ±300. */
export function suggestedOffsetMs(currentOffsetMs: number, stats: Pick<TimingStats, 'suggestedOffsetAdjustMs'>): number {
  const cur = Number.isFinite(currentOffsetMs) ? currentOffsetMs : 0;
  const v = Math.round(cur + stats.suggestedOffsetAdjustMs);
  return Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, v));
}

export interface HistogramBin {
  /** Inclusive lower edge (ms). */
  from: number;
  /** Exclusive upper edge (ms); the last bin includes its upper edge. */
  to: number;
  count: number;
}

export interface Histogram {
  bins: HistogramBin[];
  binMs: number;
  rangeMs: number;
  /** Largest bin count (≥ 0). */
  peak: number;
  /** Samples outside ±range (clamped into the edge bins, also counted here). */
  outliers: number;
}

/**
 * Bucket deltas into equal-width bins over [-rangeMs, +rangeMs]. Out-of-range values are clamped
 * into the edge bins (and reported in `outliers`). Default range = GOOD window, 10 ms bins.
 */
export function timingHistogram(deltas: readonly number[], binMs = 10, rangeMs = MAX_JUDGED_DELTA_MS): Histogram {
  const bw = Number.isFinite(binMs) && binMs > 0 ? binMs : 10;
  const range = Number.isFinite(rangeMs) && rangeMs > 0 ? rangeMs : MAX_JUDGED_DELTA_MS;
  const nb = Math.max(1, Math.ceil((2 * range) / bw));
  const bins: HistogramBin[] = [];
  for (let i = 0; i < nb; i++) bins.push({ from: -range + i * bw, to: Math.min(range, -range + (i + 1) * bw), count: 0 });
  let outliers = 0;
  for (const d of deltas) {
    if (typeof d !== 'number' || !Number.isFinite(d)) continue;
    if (d < -range || d > range) outliers++;
    const i = Math.min(nb - 1, Math.max(0, Math.floor((d + range) / bw)));
    bins[i].count++;
  }
  return { bins, binMs: bw, rangeMs: range, peak: bins.reduce((m, b) => Math.max(m, b.count), 0), outliers };
}
