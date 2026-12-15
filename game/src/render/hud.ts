// HUD: drawn only in the side gutters (x < 80 and x >= 400), never over the lanes (SPEC §5).
// Each gutter is clipped so glows cannot bleed across the outer separators.
//
//   left gutter  [0, 79)   : vertical song title + vertical progress bar
//   right gutter [401, 480): score, accuracy, combo, max combo, judgment counts

import type { ScoreState } from '../core/types';
import { HEIGHT, LANES_RIGHT, LANE_X0, SEPARATOR_W } from './geometry';
import { FONT_STACK, HUD, JUDGMENT_COLORS, MONO_STACK } from './theme';
import { hexToRgba, roundRect } from './effects';

/** Gutter rectangles (exclusive of the separators at x=80 and x=400). */
export const LEFT_GUTTER = { x: 0, y: 0, w: LANE_X0 - SEPARATOR_W / 2, h: HEIGHT };
export const RIGHT_GUTTER = {
  x: LANES_RIGHT + SEPARATOR_W / 2, y: 0, w: 480 - (LANES_RIGHT + SEPARATOR_W / 2), h: HEIGHT,
};

export const PROGRESS_BAR = { x: 56, y: 24, w: 6, h: 576 };

export interface HudData {
  score: ScoreState;
  title: string;
  /** 0..1 song progress. */
  progress: number;
}

/** Score formatted with a fixed 7-digit width ("0123456"). */
export function formatScore(score: number): string {
  return String(Math.max(0, Math.round(score))).padStart(7, '0');
}

/** Accuracy with two decimals (SPEC §4) and a percent sign. */
export function formatAccuracy(acc: number): string {
  return `${(Number.isFinite(acc) ? acc : 0).toFixed(2)}%`;
}

/** Clamp to [0,1], mapping NaN to 0. */
export function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

/** Truncate a title to at most `max` characters with an ellipsis. */
export function ellipsize(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function clip(ctx: CanvasRenderingContext2D, r: { x: number; y: number; w: number; h: number }) {
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
}

export function drawLeftGutter(ctx: CanvasRenderingContext2D, title: string, progress: number): void {
  ctx.save();
  clip(ctx, LEFT_GUTTER);

  // Vertical title, reading bottom-to-top.
  ctx.save();
  ctx.translate(30, PROGRESS_BAR.y + PROGRESS_BAR.h);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = HUD.value;
  ctx.font = `700 16px ${FONT_STACK}`;
  ctx.fillText(ellipsize(title.toUpperCase(), 36), 0, 0);
  ctx.fillStyle = HUD.label;
  ctx.font = `600 9px ${MONO_STACK}`;
  ctx.fillText('BEATPILOT', 0, 16);
  ctx.restore();

  // Progress track + fill (top → bottom, like the notes' travel direction reversed).
  const p = clamp01(progress);
  const { x, y, w, h } = PROGRESS_BAR;
  ctx.fillStyle = HUD.dim;
  roundRect(ctx, x, y, w, h, w / 2);
  ctx.fill();
  if (p > 0) {
    const fillH = Math.max(w, h * p);
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, '#4cc9f0');
    g.addColorStop(1, '#ff4d6d');
    ctx.fillStyle = g;
    ctx.shadowColor = hexToRgba(HUD.accent, 0.8);
    ctx.shadowBlur = 8;
    roundRect(ctx, x, y, w, fillH, w / 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }
  ctx.fillStyle = HUD.label;
  ctx.font = `600 9px ${MONO_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(`${Math.floor(p * 100)}%`, x + w / 2, y + h + 6);
  ctx.restore();
}

export function drawRightGutter(ctx: CanvasRenderingContext2D, s: ScoreState): void {
  const cx = RIGHT_GUTTER.x + RIGHT_GUTTER.w / 2;
  ctx.save();
  clip(ctx, RIGHT_GUTTER);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';

  const label = (text: string, y: number) => {
    ctx.fillStyle = HUD.label;
    ctx.font = `600 9px ${MONO_STACK}`;
    ctx.fillText(text, cx, y);
  };

  label('SCORE', 34);
  ctx.fillStyle = HUD.value;
  ctx.font = `700 14px ${MONO_STACK}`;
  ctx.fillText(formatScore(s.score), cx, 52);

  label('ACCURACY', 82);
  ctx.fillStyle = HUD.value;
  ctx.font = `700 14px ${MONO_STACK}`;
  // HUD shows the running accuracy over judgments so far (ScoreState.accuracy is over the
  // whole chart per SPEC §4, which reads as "29%" mid-song even on a perfect run).
  const running = s.judged > 0 && s.total > 0 ? (s.accuracy * s.total) / s.judged : 100;
  ctx.fillText(formatAccuracy(running), cx, 100);

  label('COMBO', 150);
  ctx.fillStyle = s.combo > 0 ? HUD.combo : HUD.dim;
  ctx.font = `800 ${s.combo >= 1000 ? 22 : 28}px ${FONT_STACK}`;
  if (s.combo >= 10) {
    ctx.shadowColor = HUD.comboGlow;
    ctx.shadowBlur = 12;
  }
  ctx.fillText(String(s.combo), cx, 182);
  ctx.shadowBlur = 0;
  label(`MAX ${s.maxCombo}`, 198);

  // Judgment counts
  const rows: [keyof typeof JUDGMENT_COLORS, string][] = [
    ['PERFECT', 'PF'], ['GREAT', 'GR'], ['GOOD', 'GD'], ['MISS', 'MS'],
  ];
  let y = 240;
  ctx.font = `600 10px ${MONO_STACK}`;
  for (const [j, short] of rows) {
    ctx.textAlign = 'left';
    ctx.fillStyle = JUDGMENT_COLORS[j];
    ctx.fillText(short, RIGHT_GUTTER.x + 8, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = HUD.value;
    ctx.fillText(String(s.counts[j] ?? 0), RIGHT_GUTTER.x + RIGHT_GUTTER.w - 8, y);
    y += 16;
  }

  label(`${s.judged}/${s.total}`, y + 10);
  ctx.restore();
}

/** Draw the full HUD into the side gutters. */
export function drawHud(ctx: CanvasRenderingContext2D, data: HudData): void {
  drawLeftGutter(ctx, data.title, data.progress);
  drawRightGutter(ctx, data.score);
}
