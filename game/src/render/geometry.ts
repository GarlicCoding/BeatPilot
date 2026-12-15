// Pure playfield geometry & color helpers (SPEC §5).
//
// Everything here works in LOGICAL pixels (480×720). The Python renderer (ai/beatpilot/render.py)
// and the vision agent rely on exactly the same geometry, so all constants come from
// spec/rules.json and all positions are rounded to whole logical pixels the same way:
//   y = Math.round(judgeY - (t - now) * speed)
// (round-half-up; Python must use floor(x + 0.5), not banker's round()).

import rules from '../../../spec/rules.json';
import type { Lane } from '../core/types';

export const PF = rules.playfield;

export const WIDTH = PF.width;               // 480
export const HEIGHT = PF.height;             // 720
export const LANES = rules.lanes;            // 4
export const LANE_X0 = PF.laneX0;            // 80
export const LANE_W = PF.laneWidth;          // 80
export const LANES_RIGHT = LANE_X0 + LANES * LANE_W; // 400 (exclusive)
export const JUDGE_Y = PF.judgeY;            // 612
export const JUDGE_THICKNESS = PF.judgeThickness; // 4 → rows 610..613
/** First row of the judge line (612 - 2 = 610). */
export const JUDGE_TOP = JUDGE_Y - JUDGE_THICKNESS / 2;
export const NOTE_W = PF.noteWidth;          // 72
export const NOTE_H = PF.noteHeight;         // 18
export const HOLD_W = PF.holdWidth;          // 48
export const HOLD_ALPHA = PF.holdAlpha;      // 0.45
export const EFFECTS_MIN_Y = PF.effectsMinY; // 640
/** Upper bound of the "note area": nothing but notes/lanes is drawn above this. */
export const NOTE_AREA_MAX_Y = 600;
export const SEPARATOR_W = 2;
export const DEFAULT_SPEED = PF.defaultSpeed;

export const BACKGROUND = PF.background;
export const SEPARATOR_COLOR = PF.separatorColor;
export const JUDGE_COLOR = PF.judgeColor;
export const NOTE_COLORS: readonly string[] = PF.noteColors;

export interface Rect { x: number; y: number; w: number; h: number }

/** Pressed-lane highlight alpha (SPEC §5.1). */
export const HIGHLIGHT_ALPHA = 0.25;

/**
 * Round half toward +inf, written literally as floor(x + 0.5) so results match the Python
 * renderer's round_half_up bit-for-bit (Math.round differs on a few edge floats).
 */
export function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

/** Left edge of a lane (x0 = 80 + 80*i). */
export function laneX(lane: number): number {
  return LANE_X0 + LANE_W * lane;
}

/** Horizontal centre of a lane. */
export function laneCenterX(lane: number): number {
  return laneX(lane) + LANE_W / 2;
}

/** Lane index containing logical x, or -1 when x is outside the lanes. */
export function laneAt(x: number): number {
  if (x < LANE_X0 || x >= LANES_RIGHT) return -1;
  return Math.floor((x - LANE_X0) / LANE_W);
}

/**
 * Y of the note's bottom edge (whole logical pixels): judge line when now == t,
 * moving down at `speed` px/ms.
 */
export function noteY(now: number, t: number, speed: number): number {
  return roundHalfUp(JUDGE_Y - (t - now) * speed);
}

/** Note head rectangle (72×18, centred in lane, bottom edge at noteY). */
export function noteRect(now: number, t: number, lane: number, speed: number): Rect {
  const yBottom = noteY(now, t, speed);
  return { x: laneX(lane) + (LANE_W - NOTE_W) / 2, y: yBottom - NOTE_H, w: NOTE_W, h: NOTE_H };
}

/**
 * Hold body rectangle (48 px wide, centred): rows [yb_tail, yb_head). While the hold is being
 * held the head is not drawn and the body spans [yb_tail, 612) — it is "consumed" at the line.
 */
export function holdBodyRect(
  now: number, t: number, dur: number, lane: number, speed: number, holding = false,
): Rect {
  const yHead = holding ? JUDGE_Y : noteY(now, t, speed);
  const yTail = noteY(now, t + dur, speed);
  return { x: laneX(lane) + (LANE_W - HOLD_W) / 2, y: yTail, w: HOLD_W, h: Math.max(0, yHead - yTail) };
}

/** Separator rectangles: 2 px wide, centred on every lane boundary x = 80, 160, …, 400. */
export function separatorRects(): Rect[] {
  const out: Rect[] = [];
  for (let i = 0; i <= LANES; i++) {
    out.push({ x: LANE_X0 + i * LANE_W - SEPARATOR_W / 2, y: 0, w: SEPARATOR_W, h: HEIGHT });
  }
  return out;
}

/** Judge line rectangle across the lanes: x∈[80,400), y∈[610,614). */
export function judgeLineRect(): Rect {
  return { x: LANE_X0, y: JUDGE_TOP, w: LANES * LANE_W, h: JUDGE_THICKNESS };
}

/** Pressed-lane highlight: cols [x0+1, x0+79), rows [640, 720). */
export function highlightRect(lane: number): Rect {
  return { x: laneX(lane) + 1, y: EFFECTS_MIN_Y, w: LANE_W - 2, h: HEIGHT - EFFECTS_MIN_Y };
}

/** True if the rect intersects the vertical band [minY, maxY) (defaults: whole canvas). */
export function isRectVisible(r: Rect, minY = 0, maxY = HEIGHT): boolean {
  return r.h > 0 && r.y < maxY && r.y + r.h > minY;
}

/**
 * Largest `t - now` (ms) at which a note can still be visible. Notes are sorted by t, so the
 * renderer stops iterating once a head is further ahead than this.
 */
export function lookaheadMs(speed: number): number {
  return speed > 0 ? JUDGE_Y / speed + 1 : Infinity;
}

// ---------------------------------------------------------------------------------- colors

export interface RGB { r: number; g: number; b: number }

export function parseHex(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`bad color: ${hex}`);
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function toHex({ r, g, b }: RGB): string {
  const h = (v: number) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/**
 * Opaque colour of `fg` at `alpha` composited over `bg`, per channel
 * round(fg*alpha + bg*(1-alpha)). Drawing the hold body with this opaque colour (instead of
 * globalAlpha) makes the result deterministic and identical to the Python renderer.
 */
export function blendOver(fg: string, alpha: number, bg: string = BACKGROUND): string {
  const f = parseHex(fg);
  const b = parseHex(bg);
  // Same expression order as Python's blend(): alpha*f + (1-alpha)*b, rounded half-up.
  const mix = (x: number, y: number) => roundHalfUp(alpha * x + (1.0 - alpha) * y);
  return toHex({ r: mix(f.r, b.r), g: mix(f.g, b.g), b: mix(f.b, b.b) });
}

export function noteColor(lane: number): string {
  return NOTE_COLORS[lane];
}

/** Hold body colour per lane (note colour at 45% over the background). */
export const HOLD_COLORS: readonly string[] = NOTE_COLORS.map((c) => blendOver(c, HOLD_ALPHA));

/** Pressed-highlight colour per lane (note colour at 25% over the background). */
export const HIGHLIGHT_COLORS: readonly string[] = NOTE_COLORS.map((c) => blendOver(c, HIGHLIGHT_ALPHA));

export function holdColor(lane: Lane | number): string {
  return HOLD_COLORS[lane];
}
