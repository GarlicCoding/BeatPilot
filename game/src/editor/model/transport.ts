// Preview transport: maps a monotonic time source (seconds, e.g. AudioContext.currentTime) to song
// ms for the editor playhead. Pure and injectable so it is unit-testable; the view drives the
// SynthSong with the same `start(when, fromMs)` numbers so audio and playhead stay aligned.

export class Transport {
  private startSec = 0;
  private fromMs = 0;
  private stopAtMs = Infinity;
  private _playing = false;
  /** Position while stopped (the cursor). */
  cursorMs = 0;
  /** Playback rate (1 = normal). Audio is only played at rate 1. */
  rate = 1;

  constructor(private readonly nowSec: () => number) {}

  get playing(): boolean { return this._playing; }

  /**
   * Start playback from `fromMs` (default: the cursor) after `leadSec` seconds.
   * Returns the time-source value at which song ms `fromMs` is reached (for SynthSong.start).
   */
  play(fromMs = this.cursorMs, leadSec = 0, stopAtMs = Infinity): number {
    this.fromMs = Math.max(0, fromMs);
    this.startSec = this.nowSec() + leadSec;
    this.stopAtMs = stopAtMs;
    this._playing = true;
    return this.startSec;
  }

  /** Stop and leave the cursor at the current position (or keep the cursor if `rewind`). */
  stop(rewind = false): void {
    if (!this._playing) return;
    const pos = this.position();
    this._playing = false;
    if (!rewind) this.cursorMs = pos;
  }

  seek(ms: number): void {
    this.cursorMs = Math.max(0, ms);
    if (this._playing) this.play(this.cursorMs, 0, this.stopAtMs);
  }

  /** Current song position in ms. Before the lead-in ends this returns slightly less than fromMs. */
  position(): number {
    if (!this._playing) return this.cursorMs;
    return this.fromMs + (this.nowSec() - this.startSec) * 1000 * this.rate;
  }

  /**
   * Call once per frame: auto-stops when the end is reached. Returns true if playback just ended.
   */
  tick(): boolean {
    if (this._playing && this.position() >= this.stopAtMs) {
      this._playing = false;
      this.cursorMs = this.stopAtMs;
      return true;
    }
    return false;
  }
}
