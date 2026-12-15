// Web Audio playback of the generated soundtrack (SPEC §6).
//
// `SynthSong` takes the pure event list from `buildSongEvents` and schedules it with a lookahead
// scheduler: a timer fires every TICK_MS and creates audio nodes only for events falling inside the
// next LOOKAHEAD_S seconds of AudioContext time. Long songs therefore never allocate thousands of
// nodes up front, and timing stays sample-accurate because every node is started at an exact
// AudioContext time (the timer only needs to be roughly on time).

import type { Chart, Lane } from '../core/types';
import { buildSongEvents, firstEventAtOrAfter, type SongEvent } from './music';

/** How far ahead (seconds of AudioContext time) events are scheduled. */
export const LOOKAHEAD_S = 0.2;
/** Scheduler timer period (ms). Must be well below LOOKAHEAD_S so no window is missed. */
export const TICK_MS = 25;
/** Events whose start time already passed by more than this (s) are dropped instead of played late. */
export const LATE_TOLERANCE_S = 0.05;

export interface SynthSongOptions {
  /** Master volume 0..1 (default 0.8). */
  volume?: number;
  /** Output node (default `ctx.destination`). */
  destination?: AudioNode;
}

/** Minimal timer surface so the scheduler can be driven by fake timers in tests. */
type IntervalHandle = ReturnType<typeof setInterval>;

/** Floor for exponential ramps (they cannot reach 0). */
const SILENT = 0.0001;

const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();

/** One second of white noise per context, deterministic content (LCG) so renders are reproducible. */
function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  let buf = noiseCache.get(ctx);
  if (!buf) {
    const len = Math.max(1, Math.floor(ctx.sampleRate));
    buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let x = 12345;
    for (let i = 0; i < len; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      data[i] = (x / 4294967296) * 2 - 1;
    }
    noiseCache.set(ctx, buf);
  }
  return buf;
}

/** Called for every source node created so the song can stop it early. */
type Track = (src: AudioScheduledSourceNode) => void;

/**
 * Create the nodes for one event, starting at ctx time `when`.
 * `skipS` > 0 means the event started `skipS` seconds before `when` (mid-song start): sustained
 * voices then play only their remaining part.
 */
export function playEvent(
  ctx: BaseAudioContext, dest: AudioNode, ev: SongEvent, when: number, track: Track, skipS = 0,
): void {
  const durS = Math.max(0.01, ev.dur / 1000 - skipS);
  switch (ev.voice) {
    case 'kick': {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(150, when);
      osc.frequency.exponentialRampToValueAtTime(45, when + Math.min(0.12, durS));
      g.gain.setValueAtTime(ev.gain, when);
      g.gain.exponentialRampToValueAtTime(SILENT, when + durS);
      osc.connect(g).connect(dest);
      startStop(osc, when, when + durS, track, g);
      break;
    }
    case 'hat': {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuffer(ctx);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(7000, when);
      const g = ctx.createGain();
      g.gain.setValueAtTime(ev.gain, when);
      g.gain.exponentialRampToValueAtTime(SILENT, when + durS);
      src.connect(hp).connect(g).connect(dest);
      startStop(src, when, when + durS, track, g, hp);
      break;
    }
    case 'pluck': {
      const osc = ctx.createOscillator();
      osc.type = ev.wave ?? 'triangle';
      osc.frequency.setValueAtTime(ev.freqs[0], when);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(ev.freqs[0] * 8, when);
      lp.frequency.exponentialRampToValueAtTime(Math.max(ev.freqs[0], 200), when + durS);
      const g = ctx.createGain();
      g.gain.setValueAtTime(SILENT, when);
      g.gain.linearRampToValueAtTime(ev.gain, when + 0.005);
      g.gain.exponentialRampToValueAtTime(SILENT, when + durS);
      osc.connect(lp).connect(g).connect(dest);
      startStop(osc, when, when + durS, track, g, lp);
      break;
    }
    case 'bass':
    case 'pad': {
      // Sustained voices: attack, hold, short release. Pads use two detuned oscillators per chord tone.
      const attack = ev.voice === 'pad' ? 0.08 : 0.01;
      const release = ev.voice === 'pad' ? 0.25 : 0.08;
      const end = when + durS;
      const g = ctx.createGain();
      const a = skipS > 0 ? 0.02 : attack; // fade in quickly when joining mid-note
      g.gain.setValueAtTime(SILENT, when);
      g.gain.linearRampToValueAtTime(ev.gain, when + a);
      g.gain.setValueAtTime(ev.gain, Math.max(when + a, end));
      g.gain.exponentialRampToValueAtTime(SILENT, Math.max(when + a, end) + release);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(ev.voice === 'pad' ? 1400 : 600, when);
      lp.connect(g).connect(dest);
      const detunes = ev.voice === 'pad' ? [-7, 7] : [0];
      const voices = ev.freqs.length * detunes.length;
      const mix = ctx.createGain();
      mix.gain.setValueAtTime(1 / Math.sqrt(voices), when);
      mix.connect(lp);
      let first = true;
      for (const f of ev.freqs) {
        for (const d of detunes) {
          const osc = ctx.createOscillator();
          osc.type = ev.wave ?? 'sine';
          osc.frequency.setValueAtTime(f, when);
          osc.detune.setValueAtTime(d, when);
          osc.connect(mix);
          // Only the first oscillator's `ended` tears down the shared nodes (all end together).
          startStop(osc, when, end + release + 0.02, track, ...(first ? [mix, lp, g] : []));
          first = false;
        }
      }
      break;
    }
  }
}

/** Start/stop a source, register it, and disconnect it (+ helper nodes) once it has ended. */
function startStop(
  src: AudioScheduledSourceNode, when: number, stopAt: number, track: Track, ...nodes: AudioNode[]
): void {
  src.onended = () => {
    src.disconnect();
    for (const n of nodes) n.disconnect();
  };
  src.start(when);
  src.stop(stopAt);
  track(src);
}

/**
 * Generated soundtrack for a chart. Usage:
 * ```ts
 * const song = new SynthSong(ctx, chart);
 * song.start(ctx.currentTime + 0.1);      // song ms 0 plays at that ctx time
 * song.start(ctx.currentTime, 30000);     // or join at 30 s (retry from checkpoint, seeking)
 * song.stop();
 * ```
 */
export class SynthSong {
  /** Pre-computed, time-sorted events (pure function of the chart). */
  readonly events: readonly SongEvent[];
  private readonly ctx: BaseAudioContext;
  private readonly master: GainNode;
  private readonly comp: DynamicsCompressorNode;
  private readonly active = new Set<AudioScheduledSourceNode>();
  private timer: IntervalHandle | null = null;
  private cursor = 0;
  /** AudioContext time corresponding to song ms 0. */
  private ctxTimeAtZero = 0;
  private volume: number;
  /** End of the anti-click fade applied by the last stop(); restarts unmute after it. */
  private fadeEnd = 0;

  constructor(ctx: BaseAudioContext, chart: Chart, opts: SynthSongOptions = {}) {
    this.ctx = ctx;
    this.events = buildSongEvents(chart);
    this.volume = clamp01(opts.volume ?? 0.8);
    // Master bus: compressor glues the mix and prevents clipping on dense chords, then gain.
    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -18;
    this.comp.knee.value = 12;
    this.comp.ratio.value = 4;
    this.comp.attack.value = 0.003;
    this.comp.release.value = 0.2;
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    this.comp.connect(this.master).connect(opts.destination ?? ctx.destination);
  }

  /** True while the scheduler is running. */
  get playing(): boolean {
    return this.timer !== null;
  }

  /** Number of currently scheduled/sounding source nodes (useful for diagnostics/tests). */
  get activeSources(): number {
    return this.active.size;
  }

  /**
   * Begin playback so that song time `fromSongMs` sounds at AudioContext time `whenCtxTime`.
   * Sustained voices (holds/bass) that began before `fromSongMs` are resumed for their remainder.
   * Calling start while playing restarts from the new position.
   */
  start(whenCtxTime: number, fromSongMs = 0): void {
    this.stop();
    const unmuteAt = Math.max(this.ctx.currentTime, this.fadeEnd);
    this.master.gain.cancelScheduledValues(unmuteAt);
    this.master.gain.setValueAtTime(this.volume, unmuteAt);
    this.ctxTimeAtZero = whenCtxTime - fromSongMs / 1000;
    this.cursor = firstEventAtOrAfter(this.events, fromSongMs);

    // Resume sustained voices already in progress at fromSongMs.
    for (let i = 0; i < this.cursor; i++) {
      const ev = this.events[i];
      if ((ev.voice === 'pad' || ev.voice === 'bass') && ev.t + ev.dur > fromSongMs + 20) {
        playEvent(this.ctx, this.comp, ev, Math.max(whenCtxTime, this.ctx.currentTime), this.track,
          (fromSongMs - ev.t) / 1000);
      }
    }

    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** Stop the scheduler and silence everything immediately (short fade to avoid clicks). */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const now = this.ctx.currentTime;
    if (this.active.size > 0) {
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setValueAtTime(this.master.gain.value, now);
      this.master.gain.linearRampToValueAtTime(0, now + 0.02);
      this.fadeEnd = now + 0.03;
      for (const src of this.active) {
        try {
          src.stop(now + 0.03);
        } catch {
          // Source never started or already stopped: nothing to do.
        }
      }
      this.active.clear();
    }
  }

  /** Change master volume (0..1) smoothly, also while playing. */
  setVolume(v: number): void {
    this.volume = clamp01(v);
    this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
  }

  /** Schedule every pending event whose start falls before `currentTime + LOOKAHEAD_S`. */
  private tick(): void {
    const now = this.ctx.currentTime;
    const horizon = now + LOOKAHEAD_S;
    while (this.cursor < this.events.length) {
      const ev = this.events[this.cursor];
      const when = this.ctxTimeAtZero + ev.t / 1000;
      if (when >= horizon) break;
      this.cursor++;
      // Timer starved (background tab, GC pause): drop stale events rather than burst them.
      if (when < now - LATE_TOLERANCE_S) continue;
      playEvent(this.ctx, this.comp, ev, Math.max(when, now), this.track);
    }
    if (this.cursor >= this.events.length && this.timer !== null) {
      // Everything is scheduled; sources clean themselves up via onended.
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private readonly track: Track = (src) => {
    this.active.add(src);
    const prev = src.onended;
    src.onended = (e) => {
      this.active.delete(src);
      if (prev) prev.call(src, e);
    };
  };
}

/** Per-lane pitches for the hit tick (outer lanes lower, inner lanes higher). */
const HIT_FREQS: readonly number[] = [1320, 1760, 1760, 1320];

/**
 * Short percussive click for player feedback on key press. Independent of the song bus so it can
 * be used without a SynthSong. `volume` 0..1 (default 0.5).
 */
export function playHitSound(
  ctx: BaseAudioContext, lane: Lane, opts: { volume?: number; destination?: AudioNode; when?: number } = {},
): void {
  const vol = clamp01(opts.volume ?? 0.5);
  if (vol <= 0) return;
  const when = Math.max(opts.when ?? ctx.currentTime, ctx.currentTime);
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(HIT_FREQS[lane] ?? 1500, when);
  osc.frequency.exponentialRampToValueAtTime((HIT_FREQS[lane] ?? 1500) / 2, when + 0.04);
  g.gain.setValueAtTime(0.25 * vol, when);
  g.gain.exponentialRampToValueAtTime(SILENT, when + 0.05);
  osc.connect(g).connect(opts.destination ?? ctx.destination);
  startStop(osc, when, when + 0.06, () => {}, g);
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
