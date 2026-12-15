// Autoplay bot: turns a chart into a Replay of key events (SPEC §7).
// With humanize = 0 every press lands exactly on note.t (all PERFECT); with humanize > 0 press
// times get gaussian jitter (std in ms) from a seeded PRNG so results are reproducible.

import type { Chart, InputEvent, Lane, Note, Replay } from '../core/types';
import { gaussian, mulberry32 } from './prng';

export interface AutoplayOptions {
  /** Std-dev of gaussian press-timing error in ms. 0 / undefined = frame-perfect bot. */
  humanize?: number;
  /** PRNG seed for humanized timing (default 1). */
  seed?: number;
}

/** How long a tap key stays down before release (ms). */
export const TAP_HOLD_MS = 60;

const LANES = 4;

/** Sorts events by time; at equal times releases come before presses, then by lane. */
export function compareEvents(a: InputEvent, b: InputEvent): number {
  return a.t - b.t || Number(a.down) - Number(b.down) || a.lane - b.lane;
}

/**
 * Generates a replay that plays `chart`.
 *
 * Per lane the bot emits strictly alternating down/up events:
 * - press at `t` (+ gaussian noise when humanized), rounded to an integer ms;
 * - taps release after {@link TAP_HOLD_MS}, or 1 ms before the next press in that lane;
 * - holds release exactly at `t + dur` (held to the end, so the tail is PERFECT).
 * Presses are clamped to come after the previous release in the same lane, so heavy
 * humanization can never produce overlapping/invalid key states.
 */
export function autoplayReplay(chart: Chart, opts: AutoplayOptions = {}): Replay {
  const std = Math.max(0, opts.humanize ?? 0);
  const noise = std > 0 ? gaussian(mulberry32(opts.seed ?? 1), 0, std) : () => 0;

  // Draw noise in global chart order so a note's jitter doesn't depend on lane grouping.
  const sorted = chart.notes
    .map((note, i) => ({ note, i }))
    .sort((a, b) => a.note.t - b.note.t || a.note.lane - b.note.lane || a.i - b.i)
    .map(({ note }) => ({ note, press: Math.round(note.t + noise()) }));

  const byLane: { note: Note; press: number }[][] = Array.from({ length: LANES }, () => []);
  for (const item of sorted) byLane[item.note.lane].push(item);

  const events: InputEvent[] = [];
  for (let lane = 0; lane < LANES; lane++) {
    const items = byLane[lane];
    let lastUp = -Infinity;
    for (let k = 0; k < items.length; k++) {
      const { note } = items[k];
      const down = Math.max(items[k].press, lastUp + 1);
      let up =
        note.type === 'hold' ? note.t + (note.dur ?? 0) : down + TAP_HOLD_MS;
      const next = items[k + 1];
      if (next) up = Math.min(up, next.press - 1);
      up = Math.max(up, down + 1);
      events.push({ t: down, lane: lane as Lane, down: true });
      events.push({ t: up, lane: lane as Lane, down: false });
      lastUp = up;
    }
  }

  events.sort(compareEvents);
  return { chartId: chart.meta.id, player: 'autoplay', events };
}
