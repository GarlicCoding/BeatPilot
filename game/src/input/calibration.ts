// Offset calibration: the player taps along to a metronome; each tap's error (tap - beat, ms) is
// collected and the robust centre of the distribution becomes the suggested Settings.offsetMs.

export interface OffsetCalibratorOptions {
  /** Taps further than this from the beat (ms) are discarded outright (missed beat). Default 400. */
  maxAbsDeltaMs?: number;
  /** Outlier threshold in scaled MADs around the median. Default 3. */
  madThreshold?: number;
}

function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const m = n >> 1;
  return n % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/** 1.4826 makes MAD a consistent estimator of the standard deviation for normal data. */
const MAD_SCALE = 1.4826;

export class OffsetCalibrator {
  private readonly deltas: number[] = [];
  private readonly maxAbs: number;
  private readonly k: number;

  constructor(opts: OffsetCalibratorOptions = {}) {
    this.maxAbs = opts.maxAbsDeltaMs ?? 400;
    this.k = opts.madThreshold ?? 3;
  }

  /**
   * Record one tap error, `tapTime - beatTime` in ms (positive = late).
   * Non-finite or absurdly large values are ignored. Returns whether the tap was accepted.
   */
  addTap(deltaMs: number): boolean {
    if (!Number.isFinite(deltaMs) || Math.abs(deltaMs) > this.maxAbs) return false;
    this.deltas.push(deltaMs);
    return true;
  }

  /** Number of accepted taps (before outlier rejection). */
  get count(): number {
    return this.deltas.length;
  }

  reset(): void {
    this.deltas.length = 0;
  }

  /** Taps that survive median/MAD outlier rejection, sorted ascending. */
  inliers(): number[] {
    const sorted = [...this.deltas].sort((a, b) => a - b);
    if (sorted.length < 3) return sorted;
    const med = median(sorted);
    const mad = median(sorted.map((d) => Math.abs(d - med)).sort((a, b) => a - b)) * MAD_SCALE;
    // A tiny floor keeps perfectly consistent tappers from rejecting a 1 ms deviation.
    const limit = this.k * Math.max(mad, 1);
    return sorted.filter((d) => Math.abs(d - med) <= limit);
  }

  /**
   * Suggested Settings.offsetMs (integer ms): median of the inlier tap errors, 0 with no taps.
   * Positive means the player hits late, so input timestamps should be shifted earlier.
   */
  suggestedOffset(): number {
    const v = Math.round(median(this.inliers()));
    return v === 0 ? 0 : v; // avoid -0
  }

  /** Spread (scaled MAD, ms) of the inliers: a rough consistency indicator for the UI. */
  spread(): number {
    const xs = this.inliers();
    if (xs.length === 0) return 0;
    const med = median(xs);
    return median(xs.map((d) => Math.abs(d - med)).sort((a, b) => a - b)) * MAD_SCALE;
  }
}
