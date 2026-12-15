/**
 * Score keeping per docs/SPEC.md §4.
 *
 * Σweight is always recomputed from the judgment counts in the fixed order PERFECT, GREAT, GOOD,
 * MISS (SPEC §3.1.6). To make the result independent of floating-point summation details (a naive
 * float loop gives 15*1.0 + 14*0.7 + 13*0.3 = 28.699999999999996, Python >= 3.12 `sum()` gives
 * 28.7), the sum is done in exact integers: every weight is scaled to thousandths ("milli-weights",
 * rules.json weights must be multiples of 0.001). Score and accuracy are then each a single
 * correctly-rounded operation on exact integers, bit-identical to the Python mirror
 * (`ai/beatpilot/judge.py`).
 */
import type { Judgment, JudgmentEvent, ScoreState } from './types';
import { rules as defaultRules, type Rules } from './rules';

const JUDGMENTS: readonly Judgment[] = ['PERFECT', 'GREAT', 'GOOD', 'MISS'];

/** Tolerance for rank thresholds so e.g. 94.99999999999999 still counts as 95. */
const RANK_EPSILON = 1e-9;

/** Rank letter for an accuracy (0..100) per the `ranks` table in rules. */
export function rankFor(accuracy: number, r: Readonly<Rules> = defaultRules): string {
  for (const [rank, min] of r.ranks) {
    if (accuracy + RANK_EPSILON >= min) return rank;
  }
  return r.ranks[r.ranks.length - 1][0];
}

/** Weights are scaled by this factor to integers before summation. */
export const WEIGHT_SCALE = 1000;

/**
 * Integer milli-weight per judgment. Throws if a weight in rules is not a multiple of 1/WEIGHT_SCALE
 * (exactness would be lost) or is negative.
 */
export function milliWeights(r: Readonly<Rules> = defaultRules): Record<Judgment, number> {
  const out = {} as Record<Judgment, number>;
  for (const j of JUDGMENTS) {
    const scaled = r.weights[j] * WEIGHT_SCALE;
    const m = Math.round(scaled);
    if (!(m >= 0) || Math.abs(scaled - m) > 1e-6) {
      throw new RangeError(`weight for ${j} must be a non-negative multiple of 0.001: ${r.weights[j]}`);
    }
    out[j] = m;
  }
  return out;
}

/**
 * `floor(maxScore * W / (WEIGHT_SCALE * n) + 0.5)` computed exactly in integers (W = Σ milli-weights).
 * All intermediates stay far below 2^53 for any realistic chart.
 */
export function exactScore(maxScore: number, milliSum: number, n: number): number {
  if (n <= 0) return 0;
  const den = WEIGHT_SCALE * n;
  const num = 2 * maxScore * milliSum + den; // floor((2·M·W + den) / (2·den)) == floor(M·W/den + 1/2)
  const d2 = 2 * den;
  return (num - (num % d2)) / d2; // exact integer floor division (all operands are safe integers)
}

export class ScoreKeeper {
  private readonly counts: Record<Judgment, number> = { PERFECT: 0, GREAT: 0, GOOD: 0, MISS: 0 };
  private combo = 0;
  private maxCombo = 0;
  private judged = 0;
  private readonly milli: Record<Judgment, number>;

  /**
   * @param total N = taps + 2 * holds (the denominator for accuracy and score).
   */
  constructor(
    readonly total: number,
    private readonly r: Readonly<Rules> = defaultRules,
  ) {
    if (!Number.isInteger(total) || total < 0) throw new RangeError(`invalid total: ${total}`);
    this.milli = milliWeights(r);
  }

  apply(ev: JudgmentEvent): void {
    this.counts[ev.judgment]++;
    this.judged++;
    if (ev.judgment === 'MISS') {
      this.combo = 0;
    } else {
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
    }
  }

  /** Σ milli-weights (exact integer), from counts in fixed order PERFECT, GREAT, GOOD, MISS. */
  milliWeightSum(): number {
    let s = 0;
    for (const j of JUDGMENTS) s += this.counts[j] * this.milli[j];
    return s;
  }

  /** Σweight (= milliWeightSum() / 1000, one correctly-rounded division). */
  weightSum(): number {
    return this.milliWeightSum() / WEIGHT_SCALE;
  }

  /** Snapshot of the current score (a fresh object every call). */
  get state(): ScoreState {
    const w = this.milliWeightSum();
    const n = this.total;
    return {
      // An empty chart has nothing to score: 0 rather than NaN.
      score: exactScore(this.r.maxScore, w, n),
      // 100 * (w / 1000) / n == w / (10 * n): a single rounding of an exact integer ratio.
      accuracy: n > 0 ? (w * 100) / (WEIGHT_SCALE * n) : 0,
      combo: this.combo,
      maxCombo: this.maxCombo,
      counts: { ...this.counts },
      judged: this.judged,
      total: n,
    };
  }

  rank(): string {
    return rankFor(this.state.accuracy, this.r);
  }

  /** True while no MISS has been recorded. */
  fullCombo(): boolean {
    return this.counts.MISS === 0;
  }
}
