// Decorative palette for HUD and effects. These colours never appear in the note area (y < 600),
// so they cannot confuse the vision agent's colour masks.

import type { Judgment } from '../core/types';

export const FONT_STACK = `"Inter", "Segoe UI", system-ui, -apple-system, sans-serif`;
export const MONO_STACK = `"JetBrains Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace`;

export const JUDGMENT_COLORS: Record<Judgment, string> = {
  PERFECT: '#ffd166',
  GREAT: '#06d6a0',
  GOOD: '#4cc9f0',
  MISS: '#ff4d6d',
};

export const HUD = {
  label: '#6b7a99',
  value: '#e6ecff',
  accent: '#4cc9f0',
  dim: '#1f2a44',
  panel: '#111729',
  combo: '#f1faee',
  comboGlow: '#4cc9f0',
} as const;

export const EFFECT_TIMING = {
  /** Judgment popup lifetime (ms). */
  popupMs: 450,
  /** Lane hit-flash lifetime (ms). */
  flashMs: 180,
} as const;
