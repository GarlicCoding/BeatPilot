import { describe, expect, it } from 'vitest';
import type { EditorNote } from './doc';
import { MAX_PX_PER_MS, MIN_PX_PER_MS, Viewport, hitTest, notesInBox } from './viewport';

const vp = () => new Viewport({ pxPerMs: 0.5, scrollMs: 0, width: 500, height: 600 });

describe('Viewport mapping', () => {
  it('maps time <-> y with time running upward', () => {
    const v = vp();
    expect(v.timeToY(0)).toBe(v.baseY);
    expect(v.timeToY(100)).toBe(v.baseY - 50);
    expect(v.yToTime(v.timeToY(1234))).toBeCloseTo(1234);
    const r = v.visibleRange();
    expect(r.from).toBeLessThan(0);
    expect(r.to).toBeCloseTo((v.baseY) / 0.5);
  });

  it('maps x to lanes', () => {
    const v = vp();
    expect(v.laneAt(10)).toBeNull();
    expect(v.laneAt(72)).toBe(0);
    expect(v.laneAt(72 + 80 * 3 + 79)).toBe(3);
    expect(v.laneAt(72 + 320)).toBeNull();
    expect(v.laneAtClamped(0)).toBe(0);
    expect(v.laneAtClamped(9999)).toBe(3);
  });

  it('zoomAt keeps the time under the pointer fixed and clamps', () => {
    const v = vp();
    v.scrollMs = 1000;
    const y = 200;
    const t = v.yToTime(y);
    v.zoomAt(2, y);
    expect(v.pxPerMs).toBe(1);
    expect(v.yToTime(y)).toBeCloseTo(t);
    v.zoomAt(1000, y);
    expect(v.pxPerMs).toBe(MAX_PX_PER_MS);
    v.zoomAt(1e-6, y);
    expect(v.pxPerMs).toBe(MIN_PX_PER_MS);
  });

  it('scroll is limited near zero and ensureVisible scrolls only when needed', () => {
    const v = vp();
    v.scrollByPx(-10000);
    expect(v.scrollMs).toBeGreaterThan(-200);
    v.setScroll(0);
    expect(v.ensureVisible(100)).toBe(false);
    expect(v.ensureVisible(5000)).toBe(true);
    const y = v.timeToY(5000);
    expect(y).toBeGreaterThanOrEqual(79);
    expect(v.ensureVisible(0)).toBe(true);
    expect(v.timeToY(0)).toBeLessThanOrEqual(v.height - 79);
  });
});

describe('hitTest', () => {
  const notes: EditorNote[] = [
    { id: 1, t: 100, lane: 0, type: 'tap' },
    { id: 2, t: 200, lane: 1, type: 'hold', dur: 400 },
  ];

  it('hits taps by their head rect', () => {
    const v = vp();
    const r = v.noteRect(notes[0]);
    expect(hitTest(notes, r.x + 5, r.y + r.h / 2, v)).toEqual({ id: 1, part: 'head' });
    expect(hitTest(notes, r.x + 5, r.y - 30, v)).toBeNull();
    expect(hitTest(notes, 5, r.y + 2, v)).toBeNull();
  });

  it('distinguishes hold head, body and tail handle', () => {
    const v = vp();
    const r = v.noteRect(notes[1]);
    expect(hitTest(notes, r.x + 5, r.y + 2, v)).toEqual({ id: 2, part: 'tail' });
    expect(hitTest(notes, r.x + 5, r.y + r.h / 2, v)).toEqual({ id: 2, part: 'body' });
    expect(hitTest(notes, r.x + 5, r.y + r.h - 3, v)).toEqual({ id: 2, part: 'head' });
  });

  it('notesInBox selects by time span and lane range', () => {
    expect(notesInBox(notes, 0, 150, 0, 3)).toEqual([1]);
    expect(notesInBox(notes, 500, 0, 1, 0)).toEqual([1, 2]);
    expect(notesInBox(notes, 550, 700, 0, 3)).toEqual([2]); // inside the hold body
    expect(notesInBox(notes, 0, 1000, 2, 3)).toEqual([]);
  });
});
