// Pure, deterministic music generation for the synth soundtrack (SPEC §6).
//
// `buildSongEvents(chart)` turns a chart into a flat, time-sorted list of musical events. It has no
// Web Audio dependency, so it is fully unit-testable; `synth.ts` schedules these events on an
// AudioContext. Same chart (same seed/style/bpm/notes) ⇒ exactly the same event list.

import type { Chart, Lane } from '../core/types';

/** Instrument voices understood by the scheduler. */
export type Voice = 'kick' | 'hat' | 'bass' | 'pluck' | 'pad';

/** Oscillator waveform used by melodic voices (subset of Web Audio's OscillatorType). */
export type Wave = 'sine' | 'triangle' | 'square' | 'sawtooth';

/** One musical event, in song time (ms from song start). */
export interface SongEvent {
  voice: Voice;
  /** Start time in song ms. */
  t: number;
  /** Duration in ms (envelope length / sustain length). */
  dur: number;
  /** Frequencies in Hz. Empty for unpitched voices (kick, hat). Pads carry a full chord. */
  freqs: number[];
  /** Linear peak gain, 0..1 (before the master bus). */
  gain: number;
  /** Waveform for melodic voices; undefined for drums. */
  wave?: Wave;
  /** Lane of the chart note that produced this event (pluck/pad only). */
  lane?: Lane;
}

/** Musical parameters for a chart `audio.style`. */
export interface StyleDef {
  /** Scale as semitone offsets from the key root (7 notes). */
  scale: readonly number[];
  /** Candidate chord progressions, as 0-based scale degrees, one chord per bar. */
  progressions: readonly (readonly number[])[];
  pluckWave: Wave;
  padWave: Wave;
  bassWave: Wave;
  /** Probability of an extra 16th-note ghost hat on each 16th between beats and off-beats. */
  ghostHatProb: number;
  kickGain: number;
  hatGain: number;
}

const MAJOR = [0, 2, 4, 5, 7, 9, 11] as const;
const MINOR = [0, 2, 3, 5, 7, 8, 10] as const;
const DORIAN = [0, 2, 3, 5, 7, 9, 10] as const;
const HARMONIC_MINOR = [0, 2, 3, 5, 7, 8, 11] as const;

/** Built-in styles. Unknown styles fall back to `electro`. */
export const STYLES: Readonly<Record<string, StyleDef>> = {
  electro: {
    scale: MINOR,
    progressions: [[0, 5, 2, 6], [0, 3, 5, 4], [0, 6, 5, 6]],
    pluckWave: 'sawtooth', padWave: 'sawtooth', bassWave: 'triangle',
    ghostHatProb: 0.25, kickGain: 0.9, hatGain: 0.18,
  },
  chill: {
    scale: MAJOR,
    progressions: [[0, 4, 5, 3], [0, 5, 3, 4], [3, 4, 2, 5]],
    pluckWave: 'triangle', padWave: 'triangle', bassWave: 'sine',
    ghostHatProb: 0.1, kickGain: 0.7, hatGain: 0.12,
  },
  chiptune: {
    scale: MAJOR,
    progressions: [[0, 3, 4, 0], [0, 5, 3, 4], [0, 4, 5, 4]],
    pluckWave: 'square', padWave: 'square', bassWave: 'triangle',
    ghostHatProb: 0.35, kickGain: 0.8, hatGain: 0.14,
  },
  funk: {
    scale: DORIAN,
    progressions: [[0, 3, 0, 3], [0, 1, 3, 4], [0, 6, 3, 4]],
    pluckWave: 'square', padWave: 'triangle', bassWave: 'sawtooth',
    ghostHatProb: 0.45, kickGain: 0.85, hatGain: 0.16,
  },
  dark: {
    scale: HARMONIC_MINOR,
    progressions: [[0, 5, 3, 4], [0, 3, 4, 0], [0, 5, 1, 4]],
    pluckWave: 'sawtooth', padWave: 'sawtooth', bassWave: 'sawtooth',
    ghostHatProb: 0.2, kickGain: 1.0, hatGain: 0.15,
  },
};

export const DEFAULT_STYLE = 'electro';

/** Resolved, seed-dependent musical context of a song. */
export interface SongContext {
  style: StyleDef;
  styleName: string;
  /** MIDI note number of the key root used for the bass register. */
  rootMidi: number;
  progression: readonly number[];
  beatMs: number;
  barMs: number;
  offsetMs: number;
  /** Song end in ms (events never start at/after this). */
  endMs: number;
}

const BEATS_PER_BAR = 4;
/** Upper bound for a pluck's decay so fast streams don't pile up overlapping tails. */
const PLUCK_MAX_MS = 400;

/** mulberry32: small, fast, deterministic 32-bit PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a string hash, used to derive a seed for charts without a synth seed. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Resolve style, key, progression and timing grid for a chart. Deterministic. */
export function songContext(chart: Chart): SongContext {
  const audio = chart.meta.audio;
  const seed = audio.type === 'synth' ? audio.seed : hashString(chart.meta.id);
  const requested = audio.type === 'synth' ? audio.style : DEFAULT_STYLE;
  const styleName = requested in STYLES ? requested : DEFAULT_STYLE;
  const style = STYLES[styleName];
  const rng = mulberry32(seed);
  // Key root in the bass register: MIDI 40 (E2) .. 51 (D#3).
  const rootMidi = 40 + Math.floor(rng() * 12);
  const progression = style.progressions[Math.floor(rng() * style.progressions.length)];

  const bpm = chart.meta.bpm > 0 ? chart.meta.bpm : 120;
  const beatMs = 60000 / bpm;
  let lastNoteEnd = 0;
  for (const n of chart.notes) lastNoteEnd = Math.max(lastNoteEnd, n.t + (n.dur ?? 0));
  const endMs = Math.max(chart.meta.lengthMs, lastNoteEnd + beatMs);
  return {
    style, styleName, rootMidi, progression, beatMs,
    barMs: beatMs * BEATS_PER_BAR, offsetMs: chart.meta.offsetMs, endMs,
  };
}

/** Scale degree (may exceed 6 / be negative) → MIDI note relative to `rootMidi`. */
function degreeToMidi(ctx: SongContext, degree: number): number {
  const n = ctx.style.scale.length;
  const octave = Math.floor(degree / n);
  const idx = ((degree % n) + n) % n;
  return ctx.rootMidi + 12 * octave + ctx.style.scale[idx];
}

/** Root scale degree of the chord sounding at song time `t`. */
export function chordDegreeAt(ctx: SongContext, t: number): number {
  const bar = Math.floor((t - ctx.offsetMs) / ctx.barMs);
  const len = ctx.progression.length;
  return ctx.progression[((bar % len) + len) % len];
}

/**
 * MIDI pitch for a chart note: lanes map to chord tones of the current bar's chord
 * (root, third, fifth, octave), two octaves above the bass, so simultaneous notes are consonant.
 */
export function laneMidi(ctx: SongContext, lane: Lane, t: number): number {
  const d = chordDegreeAt(ctx, t);
  const tones = [d, d + 2, d + 4, d + 7]; // triad stacked in thirds + octave
  return degreeToMidi(ctx, tones[lane]) + 24;
}

/** Triad (MIDI) of the chord at `t`, one octave above the bass, for pads. */
function chordMidis(ctx: SongContext, t: number): number[] {
  const d = chordDegreeAt(ctx, t);
  return [d, d + 2, d + 4].map((x) => degreeToMidi(ctx, x) + 12);
}

/** Compare events by time, then a fixed voice order, for a total deterministic ordering. */
const VOICE_ORDER: Record<Voice, number> = { kick: 0, bass: 1, hat: 2, pad: 3, pluck: 4 };
function compareEvents(a: SongEvent, b: SongEvent): number {
  return a.t - b.t || VOICE_ORDER[a.voice] - VOICE_ORDER[b.voice] || (a.lane ?? 0) - (b.lane ?? 0);
}

/**
 * Build the complete, time-sorted event list for a chart:
 * - kick on every beat (from bpm/offset), hi-hat on every off-beat (+ seeded 16th ghost hats),
 * - bass root on every bar downbeat following the seeded progression,
 * - one pluck per note (pitch from lane + chord), a sustained pad for every hold.
 * Events with t < 0 or t ≥ end are dropped.
 */
export function buildSongEvents(chart: Chart): SongEvent[] {
  const ctx = songContext(chart);
  const { style, beatMs, barMs, offsetMs, endMs } = ctx;
  const audio = chart.meta.audio;
  // Separate stream for groove decisions so changing the key-selection draws never shifts hats.
  const grooveRng = mulberry32((audio.type === 'synth' ? audio.seed : hashString(chart.meta.id)) ^ 0x9e3779b9);
  const events: SongEvent[] = [];
  const inRange = (t: number) => t >= 0 && t < endMs;

  // Drums: first beat index k such that offset + k*beat >= 0.
  const firstBeat = Math.ceil(-offsetMs / beatMs - 1e-9);
  for (let k = firstBeat; ; k++) {
    const t = offsetMs + k * beatMs;
    if (t >= endMs) break;
    if (inRange(t)) events.push({ voice: 'kick', t, dur: Math.min(300, beatMs), freqs: [], gain: style.kickGain });
    const off = t + beatMs / 2;
    if (inRange(off)) events.push({ voice: 'hat', t: off, dur: 50, freqs: [], gain: style.hatGain });
    // Ghost hats on the 2nd and 4th 16ths; drawn for every beat (even out of range) to keep the
    // rng stream independent of the song start.
    for (const frac of [0.25, 0.75]) {
      const roll = grooveRng();
      const tg = t + beatMs * frac;
      if (roll < style.ghostHatProb && inRange(tg)) {
        events.push({ voice: 'hat', t: tg, dur: 30, freqs: [], gain: style.hatGain * 0.5 });
      }
    }
  }

  // Bass on bar downbeats.
  const firstBar = Math.ceil(-offsetMs / barMs - 1e-9);
  for (let b = firstBar; ; b++) {
    const t = offsetMs + b * barMs;
    if (t >= endMs) break;
    if (!inRange(t)) continue;
    const midi = degreeToMidi(ctx, chordDegreeAt(ctx, t));
    events.push({
      voice: 'bass', t, dur: Math.min(barMs * 0.9, endMs - t), freqs: [midiToFreq(midi)],
      gain: 0.35, wave: style.bassWave,
    });
  }

  // Notes: count simultaneous notes so chords don't clip.
  const perTime = new Map<number, number>();
  for (const n of chart.notes) perTime.set(n.t, (perTime.get(n.t) ?? 0) + 1);
  for (const n of chart.notes) {
    if (!inRange(n.t)) continue;
    const poly = perTime.get(n.t) ?? 1;
    const gain = 0.28 / Math.sqrt(poly);
    events.push({
      voice: 'pluck', t: n.t, dur: Math.min(PLUCK_MAX_MS, beatMs), freqs: [midiToFreq(laneMidi(ctx, n.lane, n.t))],
      gain, wave: style.pluckWave, lane: n.lane,
    });
    if (n.type === 'hold' && n.dur && n.dur > 0) {
      events.push({
        voice: 'pad', t: n.t, dur: Math.min(n.dur, endMs - n.t), freqs: chordMidis(ctx, n.t).map(midiToFreq),
        gain: 0.12 / Math.sqrt(poly), wave: style.padWave, lane: n.lane,
      });
    }
  }

  events.sort(compareEvents);
  return events;
}

/** Index of the first event with `t >= ms` (binary search; events must be sorted). */
export function firstEventAtOrAfter(events: readonly SongEvent[], ms: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].t < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
