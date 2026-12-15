import { describe, expect, it } from 'vitest';
import {
  HOLD_COLORS, HIGHLIGHT_COLORS, blendOver, highlightRect, holdBodyRect, isRectVisible,
  judgeLineRect, laneAt, laneX, lookaheadMs, noteColor, noteRect, noteY, parseHex,
  roundHalfUp, separatorRects, toHex,
} from './geometry';

describe('lane geometry', () => {
  it('places lanes at x0 = 80 + 80*i', () => {
    expect([0, 1, 2, 3].map(laneX)).toEqual([80, 160, 240, 320]);
  });
  it('maps x back to lanes', () => {
    expect(laneAt(79)).toBe(-1);
    expect(laneAt(80)).toBe(0);
    expect(laneAt(399)).toBe(3);
    expect(laneAt(400)).toBe(-1);
  });
  it('separators cover cols [b-1, b+1) for every boundary', () => {
    expect(separatorRects().map((r) => [r.x, r.w, r.y, r.h])).toEqual(
      [80, 160, 240, 320, 400].map((b) => [b - 1, 2, 0, 720]),
    );
  });
  it('judge line covers rows [610,614) across lanes', () => {
    expect(judgeLineRect()).toEqual({ x: 80, y: 610, w: 320, h: 4 });
  });
  it('pressed highlight covers cols [x0+1, x0+79), rows [640,720)', () => {
    expect(highlightRect(2)).toEqual({ x: 241, y: 640, w: 78, h: 80 });
  });
});

describe('noteY / noteRect', () => {
  it('bottom edge sits on the judge line when now == t', () => {
    expect(noteY(1000, 1000, 0.6)).toBe(612);
    expect(noteRect(1000, 1000, 0, 0.6)).toEqual({ x: 84, y: 594, w: 72, h: 18 });
  });
  it('moves down at speed px/ms', () => {
    expect(noteY(0, 1000, 0.6)).toBe(12); // 612 - 600
    expect(noteY(1100, 1000, 0.6)).toBe(672);
  });
  it('rounds half up like the Python renderer (floor(x + 0.5))', () => {
    expect(noteY(0, 2.5, 1)).toBe(610); // 609.5 → 610
    expect(noteY(0, 1000.5, 0.6)).toBe(roundHalfUp(612 - 1000.5 * 0.6));
    expect(roundHalfUp(-0.5)).toBe(0);
    expect(roundHalfUp(2.5)).toBe(3);
  });
  it('centres the 72px note in each lane', () => {
    expect(noteRect(0, 0, 3, 0.6).x).toBe(324);
    expect(noteRect(0, 0, 1, 0.6).x).toBe(164);
  });
});

describe('holdBodyRect', () => {
  it('spans rows [yb_tail, yb_head), 48px centred', () => {
    const r = holdBodyRect(0, 500, 400, 1, 0.6);
    expect(r).toEqual({ x: 176, y: 612 - 540, w: 48, h: 240 });
  });
  it('is pinned to [yb_tail, 612) while holding, regardless of head position', () => {
    const r = holdBodyRect(600, 500, 400, 0, 0.6, true);
    expect(r.y).toBe(612 - 180);
    expect(r.y + r.h).toBe(612);
    const early = holdBodyRect(450, 500, 400, 0, 0.6, true); // pressed 50ms early
    expect(early.y + early.h).toBe(612);
  });
  it('collapses to zero height once fully consumed', () => {
    expect(holdBodyRect(1000, 500, 400, 0, 0.6, true).h).toBe(0);
  });
});

describe('visibility', () => {
  it('culls rects outside the canvas band', () => {
    expect(isRectVisible({ x: 0, y: -18, w: 72, h: 18 })).toBe(false);
    expect(isRectVisible({ x: 0, y: -17, w: 72, h: 18 })).toBe(true);
    expect(isRectVisible({ x: 0, y: 720, w: 72, h: 18 })).toBe(false);
    expect(isRectVisible({ x: 0, y: 10, w: 72, h: 0 })).toBe(false);
  });
  it('lookahead covers the whole lane height', () => {
    expect(lookaheadMs(0.6)).toBeGreaterThanOrEqual(1020);
    expect(lookaheadMs(0)).toBe(Infinity);
  });
});

describe('colors', () => {
  it('parses and formats hex', () => {
    expect(parseHex('#4cc9f0')).toEqual({ r: 0x4c, g: 0xc9, b: 0xf0 });
    expect(toHex({ r: 1, g: 2, b: 255 })).toBe('#0102ff');
    expect(() => parseHex('red')).toThrow();
  });
  it('lane colors follow SPEC', () => {
    expect([0, 1, 2, 3].map(noteColor)).toEqual(['#4cc9f0', '#f1faee', '#f1faee', '#4cc9f0']);
  });
  it('pre-blends hold color as round_half_up(0.45*fg + 0.55*bg)', () => {
    // #4cc9f0 over #0b0f1a: r=0.45*76+0.55*11=40.25→40, g=0.45*201+0.55*15=98.7→99,
    // b=0.45*240+0.55*26=122.3→122
    expect(HOLD_COLORS[0]).toBe('#28637a');
    expect(blendOver('#ffffff', 1)).toBe('#ffffff');
    expect(blendOver('#ffffff', 0)).toBe('#0b0f1a');
  });
  it('pre-blends highlight color at 25%', () => {
    // r=0.25*76+0.75*11=27.25→27, g=0.25*201+0.75*15=61.5→62, b=0.25*240+0.75*26=79.5→80
    expect(HIGHLIGHT_COLORS[0]).toBe('#1b3e50');
  });
});
