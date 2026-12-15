// Live validation for the editor. Collects *all* note-level problems (so the user sees every
// overlap at once, with note ids to highlight), then runs the game's own `parseChart` as the final
// authority so the editor can never export a chart the game would reject.

import { CHART_RULES, ChartError, parseChart } from '../../core/chart';
import type { Chart } from '../../core/types';
import { docToChart, noteEnd, type EditorDoc, type EditorNote } from './doc';

export type Severity = 'error' | 'warning';

export interface Issue {
  severity: Severity;
  message: string;
  /** Notes involved (for highlighting / jump-to). */
  noteIds: number[];
  /** Time to jump to, if the issue is located in time. */
  t?: number;
}

export interface ChartStats {
  taps: number;
  holds: number;
  /** Total judgments N = taps + 2*holds. */
  judgments: number;
  /** Song duration (lengthMs, extended by late notes). */
  durationMs: number;
  /** Average notes per second over the span between first and last note. */
  nps: number;
  /** Highest notes count in any 1-second window. */
  peakNps: number;
}

export interface ValidationResult {
  issues: Issue[];
  /** Parsed chart when there are no errors, else null. */
  chart: Chart | null;
  stats: ChartStats;
  /** Ids of notes involved in any error. */
  badIds: Set<number>;
}

export function chartStats(notes: readonly EditorNote[], lengthMs: number): ChartStats {
  let taps = 0, holds = 0, end = lengthMs;
  for (const n of notes) {
    if (n.type === 'hold') holds++; else taps++;
    end = Math.max(end, noteEnd(n));
  }
  let nps = 0, peak = 0;
  if (notes.length > 0) {
    const times = notes.map((n) => n.t).sort((a, b) => a - b);
    const span = times[times.length - 1] - times[0];
    nps = span > 0 ? notes.length / (span / 1000) : notes.length;
    let j = 0;
    for (let i = 0; i < times.length; i++) {
      while (times[i] - times[j] >= 1000) j++;
      peak = Math.max(peak, i - j + 1);
    }
  }
  return { taps, holds, judgments: taps + 2 * holds, durationMs: end, nps, peakNps: peak };
}

export function validateDoc(doc: EditorDoc): ValidationResult {
  const issues: Issue[] = [];
  const notes = doc.notes;

  if (notes.length === 0) {
    issues.push({ severity: 'error', message: 'Chart has no notes yet: click a lane to add one.', noteIds: [] });
  }

  for (const n of notes) {
    if (n.t < 0 || !Number.isInteger(n.t)) {
      issues.push({ severity: 'error', message: `Note at ${n.t} ms has an invalid time.`, noteIds: [n.id], t: n.t });
    }
    if (n.type === 'hold' && (n.dur ?? 0) < CHART_RULES.minHoldDur) {
      issues.push({
        severity: 'error',
        message: `Hold at ${n.t} ms (lane ${n.lane + 1}) is ${n.dur ?? 0} ms; holds must be ≥ ${CHART_RULES.minHoldDur} ms.`,
        noteIds: [n.id], t: n.t,
      });
    }
  }

  // Same-lane spacing (SPEC §2): next.t > prev.t + (dur||0) + laneGapMs.
  const lastInLane: (EditorNote | undefined)[] = [];
  for (const n of notes) {
    const prev = lastInLane[n.lane];
    if (prev) {
      const minT = noteEnd(prev) + CHART_RULES.laneGapMs;
      if (n.t <= minT) {
        const what = n.t === prev.t ? 'Duplicate notes' : prev.type === 'hold' && n.t <= noteEnd(prev) ? 'Note inside a hold' : 'Notes too close';
        issues.push({
          severity: 'error',
          message: `${what} in lane ${n.lane + 1} at ${prev.t} / ${n.t} ms (need > ${CHART_RULES.laneGapMs} ms gap after ${noteEnd(prev)} ms).`,
          noteIds: [prev.id, n.id], t: n.t,
        });
      }
    }
    if (!prev || noteEnd(n) >= noteEnd(prev)) lastInLane[n.lane] = n;
  }

  const late = notes.filter((n) => noteEnd(n) > doc.meta.lengthMs);
  if (late.length > 0 && Number.isFinite(doc.meta.lengthMs)) {
    issues.push({
      severity: 'warning',
      message: `${late.length} note(s) end after the song length (${doc.meta.lengthMs} ms); the song will be extended.`,
      noteIds: late.map((n) => n.id), t: late[0].t,
    });
  }

  // Final authority: the game's parser (catches meta problems and anything we missed).
  let chart: Chart | null = null;
  const hasErrors = () => issues.some((i) => i.severity === 'error');
  try {
    const parsed = parseChart(docToChart(doc));
    if (!hasErrors()) chart = parsed;
  } catch (e) {
    if (!(e instanceof ChartError)) throw e;
    const isNoteLevel = e.path !== null && e.path.startsWith('notes');
    if (!isNoteLevel || !hasErrors()) {
      issues.unshift({ severity: 'error', message: friendlyPath(e.message), noteIds: [] });
    }
  }

  const badIds = new Set<number>();
  for (const i of issues) if (i.severity === 'error') for (const id of i.noteIds) badIds.add(id);
  return { issues, chart, stats: chartStats(notes, doc.meta.lengthMs), badIds };
}

function friendlyPath(msg: string): string {
  return msg.replace(/^meta\.audio\./, 'audio ').replace(/^meta\./, '');
}
