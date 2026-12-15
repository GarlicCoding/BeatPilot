// Live test play: the autoplay bot plays the chart in sync with the preview playhead, feeding the
// real JudgeEngine, so the author watches judgments appear on the notes and the score build up.
// Pure: the view calls `advance(songMs)` every frame.

import { autoplayReplay } from '../../ai/autoplay';
import { ReplayPlayer } from '../../ai/replay';
import { chartDurationMs } from '../../core/chart';
import { JudgeEngine } from '../../core/judge';
import { rankFor } from '../../core/score';
import type { Chart, Judgment, JudgmentEvent, ScoreState } from '../../core/types';

export class LiveTestPlay {
  readonly engine: JudgeEngine;
  readonly endMs: number;
  private readonly player: ReplayPlayer;
  private lastMs = -Infinity;
  /** Most recent judgments (for popups), newest last. */
  readonly recent: JudgmentEvent[] = [];

  constructor(readonly chart: Chart, readonly opts: { humanize?: number; seed?: number } = {}) {
    this.engine = new JudgeEngine(chart);
    this.player = new ReplayPlayer(autoplayReplay(chart, { humanize: opts.humanize ?? 0, seed: opts.seed ?? 1 }));
    this.endMs = chartDurationMs(chart) + 1000;
  }

  /**
   * Advance to song time `ms` (monotonic; earlier times are ignored). Inputs are applied in order
   * with the engine updated to each input's time first, exactly like the headless simulation.
   */
  advance(ms: number): JudgmentEvent[] {
    if (ms <= this.lastMs) return [];
    this.lastMs = ms;
    const out: JudgmentEvent[] = [];
    for (const ev of this.player.poll(ms)) {
      out.push(...this.engine.update(ev.t));
      out.push(...this.engine.input(ev));
    }
    out.push(...this.engine.update(ms));
    this.recent.push(...out);
    if (this.recent.length > 64) this.recent.splice(0, this.recent.length - 64);
    return out;
  }

  /** Run to the end instantly. */
  finish(): void {
    this.advance(this.endMs);
  }

  get done(): boolean {
    return this.engine.isFinished();
  }

  get score(): ScoreState {
    return this.engine.score;
  }

  get rank(): string {
    return rankFor(this.engine.score.accuracy);
  }

  /** Head judgment of chart note `index` (null if not judged yet). */
  headOf(index: number): Judgment | null {
    return this.engine.notes[index]?.head ?? null;
  }
}
