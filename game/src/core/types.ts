// Shared types for the BeatPilot web game. See docs/SPEC.md. Do not change without updating SPEC.

export type Lane = 0 | 1 | 2 | 3;
export type NoteType = 'tap' | 'hold';
export type Judgment = 'PERFECT' | 'GREAT' | 'GOOD' | 'MISS';

export interface Note {
  t: number;          // hit time ms
  lane: Lane;
  type: NoteType;
  dur?: number;       // hold duration ms
}

export interface ChartMeta {
  id: string;
  title: string;
  artist: string;
  bpm: number;
  offsetMs: number;
  level: number;
  lengthMs: number;
  audio: { type: 'synth'; seed: number; style: string } | { type: 'file'; src: string };
}

export interface Chart {
  version: 1;
  meta: ChartMeta;
  notes: Note[];
}

/** Runtime state of a note inside the engine. */
export interface NoteState {
  note: Note;
  index: number;
  head: Judgment | null;      // null = not judged yet
  tail: Judgment | null;      // holds only
  holding: boolean;           // hold currently active (key down after non-MISS head)
  headDelta: number | null;   // press - t
}

export interface JudgmentEvent {
  time: number;        // engine time when judged
  noteIndex: number;
  lane: Lane;
  part: 'head' | 'tail';
  judgment: Judgment;
  delta: number | null; // ms, null for auto-miss / tail
}

export interface ScoreState {
  score: number;
  accuracy: number;     // 0..100
  combo: number;
  maxCombo: number;
  counts: Record<Judgment, number>;
  judged: number;       // judgments so far
  total: number;        // N = taps + 2*holds
}

export interface InputEvent { t: number; lane: Lane; down: boolean }

export interface Replay {
  chartId: string;
  player: 'human' | 'autoplay' | 'vision' | 'rl';
  events: InputEvent[];
}

/** Interface implemented by game/src/core/judge.ts (JudgeEngine). */
export interface IJudgeEngine {
  readonly notes: NoteState[];
  /** Key press/release at engine time t. Returns judgments produced. */
  input(ev: InputEvent): JudgmentEvent[];
  /** Advance to time now: produce auto-misses and auto tail completions. */
  update(now: number): JudgmentEvent[];
  readonly score: ScoreState;
  isFinished(): boolean;
}
