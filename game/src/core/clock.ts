/**
 * Song clock for BeatPilot.
 *
 * `GameClock` reports the current *song time* in milliseconds. When an AudioContext is supplied it
 * follows `AudioContext.currentTime`, so judging stays locked to what the player hears. Because
 * `currentTime` advances in coarse steps (one render quantum, or even 10-40 ms in some browsers),
 * raw readings are jittery; we extrapolate between audio updates with the high-resolution
 * `performance.now()` and gently steer that estimate towards the audio clock. Without an
 * AudioContext the clock runs on `performance.now()` alone.
 *
 * Offset convention: `offsetMs` is the audio/visual latency compensation from Settings. A positive
 * offset means sound reaches the player late, so the reported song time is shifted back:
 * `now() = elapsedSongMs - offsetMs`.
 */

/** Anything that can report a song time in ms (GameClock, ManualClock, test doubles). */
export interface SongClock {
  now(): number;
}

/** Minimal slice of AudioContext used by the clock (eases mocking). */
export type AudioTimeSource = Pick<AudioContext, 'currentTime'> & { readonly state?: AudioContextState };

export interface GameClockOptions {
  /** High-resolution wall clock in ms. Defaults to `performance.now` (or `Date.now`). */
  perfNow?: () => number;
  /**
   * Fraction of the measured audio-vs-estimate error applied per audio update (0..1].
   * Small values give smooth output; 1 disables smoothing.
   */
  smoothing?: number;
  /** Errors larger than this (ms) cause an immediate re-sync instead of gradual correction. */
  snapThresholdMs?: number;
  /**
   * Maximum time (ms) the estimate may run ahead of the last observed audio time. Protects
   * against audio stalls (device glitch, context suspended by the browser).
   */
  maxExtrapolationMs?: number;
}

const DEFAULTS = {
  smoothing: 0.1,
  snapThresholdMs: 40,
  maxExtrapolationMs: 60,
} as const;

function defaultPerfNow(): () => number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return () => performance.now();
  }
  return () => Date.now();
}

/**
 * Produces a smoothed, monotonic millisecond timeline from AudioContext.currentTime.
 * Internal helper of GameClock; exported for unit testing.
 */
export class SmoothedAudioTime {
  private anchorAudioMs = 0;
  private anchorPerfMs = 0;
  private lastAudioMs = -1;
  private lastOutMs = -Infinity;

  constructor(
    private readonly ctx: AudioTimeSource,
    private readonly perfNow: () => number,
    private readonly smoothing: number,
    private readonly snapThresholdMs: number,
    private readonly maxExtrapolationMs: number,
  ) {
    this.resync();
  }

  /** Hard re-anchor to the current audio time (used at start/resume). */
  resync(): void {
    const audioMs = this.ctx.currentTime * 1000;
    this.anchorAudioMs = audioMs;
    this.anchorPerfMs = this.perfNow();
    this.lastAudioMs = audioMs;
    this.lastOutMs = -Infinity;
  }

  /** Smoothed audio time in ms. Never decreases between resyncs. */
  read(): number {
    const perf = this.perfNow();
    const audioMs = this.ctx.currentTime * 1000;

    // A suspended/closed context does not advance; extrapolating would run ahead of the music.
    if (this.ctx.state !== undefined && this.ctx.state !== 'running') {
      this.anchorAudioMs = audioMs;
      this.anchorPerfMs = perf;
      this.lastAudioMs = audioMs;
      return this.clampMonotonic(audioMs);
    }

    let predicted = this.anchorAudioMs + (perf - this.anchorPerfMs);

    if (audioMs !== this.lastAudioMs) {
      // New audio sample: measure error and correct the anchor.
      this.lastAudioMs = audioMs;
      const error = audioMs - predicted;
      if (Math.abs(error) > this.snapThresholdMs) {
        this.anchorAudioMs = audioMs;
        this.anchorPerfMs = perf;
        predicted = audioMs;
      } else {
        this.anchorAudioMs += error * this.smoothing;
        predicted += error * this.smoothing;
      }
    }

    // Don't extrapolate too far beyond what the audio clock has confirmed.
    const ceiling = this.lastAudioMs + this.maxExtrapolationMs;
    if (predicted > ceiling) predicted = ceiling;

    return this.clampMonotonic(predicted);
  }

  private clampMonotonic(v: number): number {
    if (v < this.lastOutMs) return this.lastOutMs;
    this.lastOutMs = v;
    return v;
  }
}

/**
 * Song-time clock. Typical use:
 * ```ts
 * const clock = new GameClock(audioCtx);
 * clock.setOffset(settings.offsetMs);
 * clock.start();          // song time 0 now
 * clock.now();            // ms since song start (minus offset)
 * ```
 */
export class GameClock implements SongClock {
  /** True between start()/resume() and pause(). */
  running = false;

  private readonly rawNow: () => number;
  private readonly smoother: SmoothedAudioTime | null;
  /** Raw time (ms) at which song time `baseSongMs` was current. */
  private startRawMs = 0;
  /** Song time (before offset) at `startRawMs`, or the frozen time while paused. */
  private baseSongMs = 0;
  private offsetMs = 0;

  constructor(ctx: AudioContext | AudioTimeSource | null, options: GameClockOptions = {}) {
    const perfNow = options.perfNow ?? defaultPerfNow();
    if (ctx) {
      const smoothing = options.smoothing ?? DEFAULTS.smoothing;
      if (!(smoothing > 0 && smoothing <= 1)) throw new RangeError('smoothing must be in (0, 1]');
      this.smoother = new SmoothedAudioTime(
        ctx,
        perfNow,
        smoothing,
        options.snapThresholdMs ?? DEFAULTS.snapThresholdMs,
        options.maxExtrapolationMs ?? DEFAULTS.maxExtrapolationMs,
      );
      const smoother = this.smoother;
      this.rawNow = () => smoother.read();
    } else {
      this.smoother = null;
      this.rawNow = perfNow;
    }
  }

  /** Start (or restart) the clock so that song time is `atSongMs` right now. */
  start(atSongMs = 0): void {
    this.smoother?.resync();
    this.baseSongMs = atSongMs;
    this.startRawMs = this.rawNow();
    this.running = true;
  }

  /** Freeze song time. No-op if not running. */
  pause(): void {
    if (!this.running) return;
    this.baseSongMs = this.elapsedSongMs();
    this.running = false;
  }

  /** Continue from the frozen song time. No-op if already running. */
  resume(): void {
    if (this.running) return;
    // The audio context may have been suspended meanwhile; re-anchor smoothing.
    this.smoother?.resync();
    this.startRawMs = this.rawNow();
    this.running = true;
  }

  /** Current song time in ms, offset applied. Before start() this is `-offsetMs`. */
  now(): number {
    return this.elapsedSongMs() - this.offsetMs;
  }

  /** Set latency compensation (ms). Takes effect immediately, also while running. */
  setOffset(ms: number): void {
    if (!Number.isFinite(ms)) throw new RangeError('offset must be a finite number');
    this.offsetMs = ms;
  }

  /** Current offset in ms. */
  getOffset(): number {
    return this.offsetMs;
  }

  private elapsedSongMs(): number {
    if (!this.running) return this.baseSongMs;
    return this.baseSongMs + (this.rawNow() - this.startRawMs);
  }
}

/**
 * Fully manual clock for tests, replays and offline rendering: time only changes when told to.
 */
export class ManualClock implements SongClock {
  private t: number;

  constructor(startMs = 0) {
    this.t = startMs;
  }

  now(): number {
    return this.t;
  }

  set(ms: number): void {
    this.t = ms;
  }

  /** Move forward by `dtMs` and return the new time. */
  advance(dtMs: number): number {
    this.t += dtMs;
    return this.t;
  }
}
