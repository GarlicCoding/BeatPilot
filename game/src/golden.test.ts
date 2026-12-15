/**
 * Golden cross-implementation tests (module X2).
 *
 * - spec/golden/handcrafted.json: adversarial cases with expectations derived by hand from
 *   docs/SPEC.md §3, §3.1 and §4.
 * - spec/golden/fuzz.json: random charts + replays with the Python engine's recorded results
 *   (per-note judgments, score state, full judgment event stream). Agreement here means the TS and
 *   Python engines behave identically on these inputs.
 *
 * Protocol (same on both sides): for each event: update(ev.t); input(ev). Then update(endTime).
 * Regenerate data with `python scripts/golden_gen.py`.
 */
import { describe, expect, it } from 'vitest';
import hand from '../../spec/golden/handcrafted.json';
import fuzz from '../../spec/golden/fuzz.json';
import { parseChart } from './core/chart';
import { JudgeEngine } from './core/judge';
import type { InputEvent, Judgment, JudgmentEvent, Lane } from './core/types';

interface NoteResult {
  head: string | null;
  tail: string | null;
}
interface Result {
  notes: NoteResult[];
  counts: Record<Judgment, number>;
  total: number;
  judged: number;
  score: number;
  accuracy: number;
  maxCombo: number;
  combo: number;
  rank: string;
  fullCombo: boolean;
}
interface GoldenCase {
  name: string;
  description?: string;
  chart: unknown;
  events: { t: number; lane: number; down: boolean }[];
  endTime: number;
  expected?: Result;
  python: Result & { events: [number, number, string, string][] };
}

function run(c: GoldenCase): Result & { finished: boolean; events: [number, number, string, string][] } {
  const eng = new JudgeEngine(parseChart(c.chart));
  const stream: JudgmentEvent[] = [];
  for (const e of c.events) {
    const ev: InputEvent = { t: e.t, lane: e.lane as Lane, down: e.down };
    stream.push(...eng.update(ev.t));
    stream.push(...eng.input(ev));
  }
  stream.push(...eng.update(c.endTime));
  const s = eng.score;
  return {
    notes: eng.notes.map((n) => ({ head: n.head, tail: n.tail })),
    counts: s.counts,
    total: s.total,
    judged: s.judged,
    score: s.score,
    accuracy: s.accuracy,
    maxCombo: s.maxCombo,
    combo: s.combo,
    rank: eng.scoreKeeper.rank(),
    fullCombo: eng.scoreKeeper.fullCombo(),
    finished: eng.isFinished(),
    events: stream.map((e) => [e.time, e.noteIndex, e.part, e.judgment]),
  };
}

function compare(expected: Result, actual: Result): void {
  expect(actual.notes).toEqual(expected.notes);
  expect(actual.counts).toEqual(expected.counts);
  expect({
    total: actual.total,
    judged: actual.judged,
    score: actual.score,
    maxCombo: actual.maxCombo,
    combo: actual.combo,
    rank: actual.rank,
    fullCombo: actual.fullCombo,
  }).toEqual({
    total: expected.total,
    judged: expected.judged,
    score: expected.score,
    maxCombo: expected.maxCombo,
    combo: expected.combo,
    rank: expected.rank,
    fullCombo: expected.fullCombo,
  });
  expect(Math.abs(actual.accuracy - expected.accuracy)).toBeLessThanOrEqual(1e-9);
}

/**
 * The JSON module types infer `events` as `(string | number)[][]`, which TS cannot narrow to the
 * tuple type, so the data is checked structurally at runtime instead of blindly cast.
 */
function loadCases(data: unknown, file: string): GoldenCase[] {
  const cases = (data as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) throw new Error(`${file}: missing "cases" array`);
  for (const c of cases as Partial<GoldenCase>[]) {
    if (typeof c.name !== 'string' || !Array.isArray(c.events) || typeof c.endTime !== 'number') {
      throw new Error(`${file}: malformed case ${JSON.stringify(c.name)}`);
    }
    if (!c.python || !Array.isArray(c.python.events)) {
      throw new Error(`${file}: case ${c.name} has no recorded python result`);
    }
  }
  return cases as GoldenCase[];
}

const handCases = loadCases(hand, 'handcrafted.json');
const fuzzCases = loadCases(fuzz, 'fuzz.json');

describe('golden: handcrafted SPEC cases (TS engine)', () => {
  it('loads a non-trivial number of cases', () => {
    expect(handCases.length).toBeGreaterThanOrEqual(30);
  });
  for (const c of handCases) {
    it(c.name, () => {
      const actual = run(c);
      expect(actual.finished).toBe(true);
      compare(c.expected as Result, actual);
    });
  }
});

describe('golden: handcrafted cases, TS vs Python event streams', () => {
  for (const c of handCases) {
    it(c.name, () => {
      expect(run(c).events).toEqual(c.python.events);
    });
  }
});

describe('golden: fuzz, TS vs recorded Python results', () => {
  it('has fuzz cases', () => {
    expect(fuzzCases.length).toBeGreaterThan(0);
  });
  for (const c of fuzzCases) {
    it(c.name, () => {
      const actual = run(c);
      compare(c.python, actual);
      expect(actual.events).toEqual(c.python.events);
    });
  }
});
