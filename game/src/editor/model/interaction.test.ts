import { describe, expect, it, vi } from 'vitest';
import type { Chart } from '../../core/types';
import { defaultMeta } from './doc';
import { ChartEditor } from './editor';
import { TimelineInteraction } from './interaction';
import { Viewport } from './viewport';

// Viewport: 0.5 px/ms, baseY = 552, lanes start at x = 72 and are 80 px wide.
// 120 bpm, snap 1/16 → 125 ms = 62.5 px per step.
function setup(chart?: Chart) {
  const ed = new ChartEditor(chart, () => 0);
  const vp = new Viewport({ pxPerMs: 0.5, scrollMs: 0, width: 500, height: 600 });
  const onSeek = vi.fn();
  const ix = new TimelineInteraction(ed, vp, onSeek);
  const laneX = (l: number) => vp.laneX(l) + 40;
  const y = (t: number) => vp.timeToY(t);
  return { ed, vp, ix, onSeek, laneX, y };
}

const sample = (): Chart => ({
  version: 1,
  meta: { ...defaultMeta(), lengthMs: 10000 },
  notes: [
    { t: 500, lane: 0, type: 'tap' },
    { t: 1000, lane: 1, type: 'hold', dur: 500 },
  ],
});

describe('TimelineInteraction', () => {
  it('click on an empty lane adds a snapped tap', () => {
    const { ed, ix, laneX, y } = setup();
    expect(ix.hover(laneX(2), y(260))).toEqual({ lane: 2, t: 250 });
    expect(ix.down(laneX(2), y(260))).toBe(true);
    expect(ix.preview()).toEqual({ kind: 'create', lane: 2, t: 250, dur: 0, isHold: false });
    expect(ix.hover(laneX(2), y(260))).toBeNull(); // no hover ghost during a gesture
    ix.up(laneX(2), y(261));
    expect(ed.toChart().notes).toEqual([{ t: 250, lane: 2, type: 'tap' }]);
    expect(ix.active).toBe(false);
  });

  it('dragging on an empty lane creates a hold (either direction), one undo step', () => {
    const { ed, ix, laneX, y } = setup();
    ix.down(laneX(1), y(1000));
    ix.move(laneX(1), y(1300));
    expect(ix.preview()).toEqual({ kind: 'create', lane: 1, t: 1000, dur: 250, isHold: true });
    ix.up(laneX(1), y(1510));
    expect(ed.toChart().notes).toEqual([{ t: 1000, lane: 1, type: 'hold', dur: 500 }]);
    ix.down(laneX(3), y(2000));
    ix.up(laneX(3), y(1500));
    expect(ed.toChart().notes[1]).toEqual({ t: 1500, lane: 3, type: 'hold', dur: 500 });
    ed.undo();
    expect(ed.notes).toHaveLength(1);
  });

  it('a short drag still places a tap', () => {
    const { ed, ix, laneX, y } = setup();
    ix.down(laneX(0), y(500));
    ix.up(laneX(0), y(560)); // 30 px, snapped span 0 → tap
    expect(ed.toChart().notes).toEqual([{ t: 500, lane: 0, type: 'tap' }]);
  });

  it('Alt disables snapping for the gesture only', () => {
    const { ed, ix, laneX, y } = setup();
    ix.down(laneX(0), y(513), 0, { alt: true });
    ix.up(laneX(0), y(513));
    expect(ed.notes[0].t).toBe(513);
    expect(ed.snapEnabled).toBe(true);
  });

  it('dragging a note moves it snapped in time and across lanes', () => {
    const { ed, ix, laneX, y } = setup(sample());
    const tap = ed.notes[0].id;
    ix.down(laneX(0), y(500) - 3);
    expect([...ed.selection]).toEqual([tap]);
    ix.move(laneX(2), y(500) - 3 - 0.5 * 260);
    expect(ix.preview()).toEqual({ kind: 'move', ids: [tap], dt: 250, dLane: 2 });
    ix.up(laneX(2), y(500) - 3 - 0.5 * 260);
    expect(ed.getNote(tap)).toMatchObject({ t: 750, lane: 2 });
    expect(ed.history.size).toBe(1);
  });

  it('moves the whole selection and clamps at lane edges / time 0', () => {
    const { ed, ix, laneX, y } = setup(sample());
    ed.selectAll();
    const [tap, hold] = ed.notes.map((n) => n.id);
    ix.down(laneX(1), y(1000) - 3);
    ix.move(laneX(3) + 30, y(0) + 400); // far right and far below 0
    ix.up(laneX(3) + 30, y(0) + 400);
    expect(ed.getNote(tap)).toMatchObject({ t: 0, lane: 2 });
    expect(ed.getNote(hold)).toMatchObject({ t: 500, lane: 3 });
  });

  it('click on a selected note (no drag) selects only it; modifier click toggles', () => {
    const { ed, ix, laneX, y } = setup(sample());
    const [tap, hold] = ed.notes.map((n) => n.id);
    ed.selectAll();
    ix.down(laneX(0), y(500) - 3);
    ix.up(laneX(0), y(500) - 3);
    expect([...ed.selection]).toEqual([tap]);
    ix.down(laneX(1), y(1000) - 3, 0, { ctrl: true });
    ix.up(laneX(1), y(1000) - 3);
    expect([...ed.selection].sort()).toEqual([tap, hold].sort());
    ix.down(laneX(0), y(500) - 3, 0, { shift: true });
    ix.up(laneX(0), y(500) - 3);
    expect([...ed.selection]).toEqual([hold]);
    expect(ed.history.size).toBe(0);
  });

  it('dragging a hold tail resizes it', () => {
    const { ed, vp, ix, laneX } = setup(sample());
    const hold = ed.notes[1].id;
    const r = vp.noteRect(ed.getNote(hold)!);
    ix.down(laneX(1), r.y + 2);
    expect(ix.gesture?.kind).toBe('resize');
    ix.move(laneX(1), vp.timeToY(2010));
    expect(ix.preview()).toEqual({ kind: 'resize', id: hold, endT: 2000 });
    ix.up(laneX(1), vp.timeToY(2010));
    expect(ed.getNote(hold)).toMatchObject({ dur: 1000 });
  });

  it('shift-drag on empty space box-selects; ctrl adds', () => {
    const { ed, ix, laneX, y } = setup(sample());
    const [tap, hold] = ed.notes.map((n) => n.id);
    ix.down(laneX(0), y(100), 0, { shift: true });
    ix.move(laneX(3), y(700));
    expect(ix.preview()).toEqual({ kind: 'box', t0: 100, t1: 700, lane0: 0, lane1: 3 });
    ix.up(laneX(3), y(700));
    expect([...ed.selection]).toEqual([tap]);
    ix.down(laneX(2), y(1200), 0, { shift: true, ctrl: true });
    ix.up(laneX(1), y(1300));
    expect([...ed.selection]).toEqual([tap, hold]);
  });

  it('right-click deletes the note under the pointer', () => {
    const { ed, ix, laneX, y } = setup(sample());
    expect(ix.down(laneX(0), y(500) - 3, 2)).toBe(false);
    expect(ed.notes).toHaveLength(1);
    expect(ix.down(laneX(3), y(500), 2)).toBe(false); // empty: nothing happens
    expect(ix.down(laneX(3), y(500), 1)).toBe(false); // middle button ignored
    expect(ed.notes).toHaveLength(1);
  });

  it('clicking and dragging in the ruler seeks', () => {
    const { ix, onSeek, y } = setup();
    expect(ix.down(10, y(1234))).toBe(true);
    ix.move(10, y(2000));
    ix.up(10, y(-100));
    expect(onSeek.mock.calls.map((c) => c[0])).toEqual([1234, 2000, 0]);
    expect(ix.preview()).toBeNull();
    expect(ix.down(480, y(0))).toBe(false); // right of the lanes
  });

  it('cancel aborts without editing', () => {
    const { ed, ix, laneX, y } = setup();
    ix.down(laneX(0), y(500));
    ix.cancel();
    ix.up(laneX(0), y(500));
    ix.move(laneX(0), y(500));
    expect(ed.notes).toHaveLength(0);
    expect(ix.preview()).toBeNull();
  });
});
