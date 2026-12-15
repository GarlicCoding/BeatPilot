/**
 * Typed view of `spec/rules.json` — the single source of numeric game constants shared by the
 * TypeScript game and the Python simulator (see docs/SPEC.md). Never hard-code these values.
 */
import rulesJson from '../../../spec/rules.json';
import type { Judgment } from './types';

/** Judgments that have a timing window (MISS is "everything else"). */
export type TimedJudgment = Exclude<Judgment, 'MISS'>;

export interface PlayfieldRules {
  width: number;
  height: number;
  background: string;
  laneX0: number;
  laneWidth: number;
  separatorColor: string;
  judgeY: number;
  judgeColor: string;
  judgeThickness: number;
  noteWidth: number;
  noteHeight: number;
  holdWidth: number;
  holdAlpha: number;
  noteColors: string[];
  defaultSpeed: number;
  effectsMinY: number;
}

export interface Rules {
  lanes: number;
  defaultKeys: string[];
  /** Max |delta| (ms, inclusive) for each judgment. */
  windows: Record<TimedJudgment, number>;
  weights: Record<Judgment, number>;
  /** A hold may be released up to this many ms before its end and still count as PERFECT. */
  holdReleaseTolerance: number;
  minHoldDur: number;
  laneGapMs: number;
  maxScore: number;
  /** [rank, minAccuracy] pairs, sorted by descending threshold. */
  ranks: [string, number][];
  playfield: PlayfieldRules;
}

/** The shared rules constant (deep-frozen so no module can mutate it at runtime). */
export const rules: Readonly<Rules> = deepFreeze(rulesJson as unknown as Rules);

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}
