// Effects layer: key-press highlights, hit flashes and judgment popups.
// SPEC §5: effects are drawn ONLY at y >= 640. Every function here clips to that band, so even
// glows (shadowBlur) cannot leak into the note area.

import type { JudgmentEvent, Judgment } from '../core/types';
import {
  EFFECTS_MIN_Y, HEIGHT, LANES, LANE_W, LANES_RIGHT, LANE_X0, WIDTH, laneX, noteColor,
} from './geometry';
import { EFFECT_TIMING, FONT_STACK, JUDGMENT_COLORS, MONO_STACK } from './theme';

const BAND_H = HEIGHT - EFFECTS_MIN_Y; // 80
const KEYCAP_Y = HEIGHT - 30;
const KEYCAP_H = 22;

/** Normalised age in [0,1) of an effect, or -1 if expired / in the future. */
export function effectProgress(now: number, eventTime: number, lifeMs: number): number {
  const age = now - eventTime;
  if (age < 0 || age >= lifeMs) return -1;
  return age / lifeMs;
}

/**
 * Latest event per lane that is still within `lifeMs`. Assumes `effects` is chronological
 * (as produced by the judge engine) and scans backward, stopping at the first expired event.
 */
export function activeFlashes(effects: readonly JudgmentEvent[], now: number, lifeMs: number):
  (JudgmentEvent | null)[] {
  const out: (JudgmentEvent | null)[] = new Array(LANES).fill(null);
  for (let i = effects.length - 1; i >= 0; i--) {
    const ev = effects[i];
    if (now - ev.time >= lifeMs) break;
    if (ev.time > now || ev.judgment === 'MISS') continue;
    if (!out[ev.lane]) out[ev.lane] = ev;
  }
  return out;
}

/** Most recent event still within the popup lifetime (scans backward). */
export function latestPopup(effects: readonly JudgmentEvent[], now: number,
  lifeMs: number = EFFECT_TIMING.popupMs): JudgmentEvent | null {
  for (let i = effects.length - 1; i >= 0; i--) {
    const ev = effects[i];
    if (now - ev.time >= lifeMs) return null;
    if (ev.time <= now) return ev;
  }
  return null;
}

/** EARLY/LATE hint for non-perfect timed hits; '' otherwise. */
export function timingHint(ev: JudgmentEvent): string {
  if (ev.delta === null || ev.judgment === 'PERFECT' || ev.judgment === 'MISS') return '';
  return ev.delta < 0 ? 'EARLY' : 'LATE';
}

function clipToBand(ctx: CanvasRenderingContext2D): void {
  ctx.beginPath();
  ctx.rect(0, EFFECTS_MIN_Y, WIDTH, BAND_H);
  ctx.clip();
}

/**
 * Decorative keycaps at the bottom of each lane (lit when pressed). The SPEC pressed-lane
 * highlight itself is a solid rectangle drawn by the playfield before the notes; this layer is
 * drawn after the judge line, clipped to y >= 640.
 */
export function drawKeycaps(ctx: CanvasRenderingContext2D, pressed: readonly boolean[],
  keyLabels?: readonly string[]): void {
  ctx.save();
  clipToBand(ctx);
  for (let lane = 0; lane < LANES; lane++) {
    const x = laneX(lane) + 1; // stay clear of the 2px separators
    const w = LANE_W - 2;
    const color = noteColor(lane);
    const down = !!pressed[lane];
    ctx.globalAlpha = down ? 1 : 0.55;
    ctx.fillStyle = down ? color : '#151c30';
    roundRect(ctx, x + 8, KEYCAP_Y, w - 16, KEYCAP_H, 5);
    ctx.fill();
    ctx.globalAlpha = 1;
    const label = keyLabels?.[lane];
    if (label) {
      ctx.fillStyle = down ? '#0b0f1a' : '#6b7a99';
      ctx.font = `700 12px ${MONO_STACK}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + w / 2, KEYCAP_Y + KEYCAP_H / 2 + 1);
    }
  }
  ctx.restore();
}

/** Short bright flash just below the effects boundary in each lane that was hit. */
export function drawHitFlashes(ctx: CanvasRenderingContext2D, effects: readonly JudgmentEvent[],
  now: number): void {
  const flashes = activeFlashes(effects, now, EFFECT_TIMING.flashMs);
  ctx.save();
  clipToBand(ctx);
  for (let lane = 0; lane < LANES; lane++) {
    const ev = flashes[lane];
    if (!ev) continue;
    const p = effectProgress(now, ev.time, EFFECT_TIMING.flashMs);
    if (p < 0) continue;
    const a = 1 - p;
    const color = JUDGMENT_COLORS[ev.judgment];
    const cx = laneX(lane) + LANE_W / 2;
    const halfW = (LANE_W / 2 - 4) * (0.6 + 0.4 * (1 - a));
    ctx.globalAlpha = a;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.fillStyle = color;
    ctx.fillRect(cx - halfW, EFFECTS_MIN_Y + 1, halfW * 2, 4);
    ctx.shadowBlur = 0;
    const g = ctx.createLinearGradient(0, EFFECTS_MIN_Y, 0, EFFECTS_MIN_Y + 36);
    g.addColorStop(0, hexToRgba(color, 0.45 * a));
    g.addColorStop(1, hexToRgba(color, 0));
    ctx.globalAlpha = 1;
    ctx.fillStyle = g;
    ctx.fillRect(laneX(lane) + 1, EFFECTS_MIN_Y, LANE_W - 2, 36);
  }
  ctx.restore();
}

/** Judgment text popup centred under the lanes, with a quick scale "pop". */
export function drawJudgmentPopup(ctx: CanvasRenderingContext2D, effects: readonly JudgmentEvent[],
  now: number): void {
  const ev = latestPopup(effects, now);
  if (!ev) return;
  const p = effectProgress(now, ev.time, EFFECT_TIMING.popupMs);
  if (p < 0) return;
  const judgment: Judgment = ev.judgment;
  const color = JUDGMENT_COLORS[judgment];
  // Ease-out pop: 1.25 → 1.0 over the first 25%, fade over the last 40%.
  const scale = p < 0.25 ? 1.25 - p : 1;
  const alpha = p < 0.6 ? 1 : 1 - (p - 0.6) / 0.4;
  const cx = (LANE_X0 + LANES_RIGHT) / 2;
  const cy = EFFECTS_MIN_Y + 22;

  ctx.save();
  clipToBand(ctx);
  ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 22px ${FONT_STACK}`;
  ctx.shadowColor = color;
  ctx.shadowBlur = 12;
  ctx.fillStyle = color;
  ctx.fillText(judgment, 0, 0);
  ctx.shadowBlur = 0;
  const hint = timingHint(ev);
  if (hint) {
    ctx.font = `600 10px ${MONO_STACK}`;
    ctx.fillStyle = '#9aa7c7';
    ctx.fillText(`${hint} ${Math.abs(ev.delta ?? 0)}ms`, 0, 16);
  }
  ctx.restore();
}

// ------------------------------------------------------------------------------- helpers

export function hexToRgba(hex: string, alpha: number): string {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number,
  h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
