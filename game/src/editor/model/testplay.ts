// Headless test play: run the autoplay bot through the real JudgeEngine and report the score.
// Lets a chart author check a chart is playable and see how hard it is for a human-like player
// (humanized timing jitter) without leaving the editor.

import { autoplayReplay } from '../../ai/autoplay';
import { chartDurationMs } from '../../core/chart';
import { JudgeEngine } from '../../core/judge';
import { rankFor } from '../../core/score';
import type { Chart, ScoreState } from '../../core/types';

export interface TestPlayResult {
  humanize: number;
  score: ScoreState;
  rank: string;
  fullCombo: boolean;
}

export function simulateAutoplay(chart: Chart, opts: { humanize?: number; seed?: number } = {}): TestPlayResult {
  const humanize = opts.humanize ?? 0;
  const replay = autoplayReplay(chart, { humanize, seed: opts.seed ?? 1 });
  const engine = new JudgeEngine(chart);
  for (const ev of replay.events) {
    engine.update(ev.t);
    engine.input(ev);
  }
  engine.update(chartDurationMs(chart) + 1000);
  const score = { ...engine.score, counts: { ...engine.score.counts } };
  return { humanize, score, rank: rankFor(score.accuracy), fullCombo: score.counts.MISS === 0 };
}

/** Humanize levels (gaussian timing std in ms) used for the difficulty sweep. */
export const SWEEP_LEVELS = [0, 15, 30, 45, 60] as const;

/** Run the bot at several humanize levels: a quick "how forgiving is this chart" curve. */
export function difficultySweep(chart: Chart, levels: readonly number[] = SWEEP_LEVELS, seed = 1): TestPlayResult[] {
  return levels.map((h) => simulateAutoplay(chart, { humanize: h, seed }));
}
