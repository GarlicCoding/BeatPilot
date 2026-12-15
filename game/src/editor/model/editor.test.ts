import { describe, expect, it, vi } from 'vitest';
import { ChartError, parseChart } from '../../core/chart';
import type { Chart } from '../../core/types';
import { defaultMeta } from './doc';
import { ChartEditor } from './editor';

// 120 bpm: beat = 500 ms, 1/16 step = 125 ms, offset 0.
const make = () => new ChartEditor(undefined, () => 0);

function sample(): Chart {
  return {
    version: 1,
    meta: { ...defaultMeta(), title: 'Sample', lengthMs: 10000 },
    notes: [
      { t: 500, lane: 0, type: 'tap' },
      { t: 1000, lane: 1, type: 'hold', dur: 500 },
      { t: 2000, lane: 3, type: 'tap' },
    ],
  };
}

describe('ChartEditor: adding and removing', () => {
  it('adds snapped taps, selects them and refuses occupied spots', () => {
    const ed = make();
    const id = ed.addTap(510, 2);
    expect(id).not.toBeNull();
    expect(ed.notes).toEqual([{ id, t: 500, lane: 2, type: 'tap' }]);
    expect([...ed.selection]).toEqual([id]);
    expect(ed.addTap(490, 2)).toBeNull();
    expect(ed.addTap(490, 1)).not.toBeNull();
  });

  it('snapping can be turned off (whole ms) and the division changed', () => {
    const ed = make();
    ed.setSnapEnabled(false);
    expect(ed.snap(512.6)).toBe(513);
    expect(ed.step).toBe(10);
    ed.setSnapEnabled(true);
    ed.setDivision(4);
    expect(ed.snap(740)).toBe(500);
    expect(ed.step).toBe(500);
  });

  it('adds holds in either drag direction; too-short holds become taps', () => {
    const ed = make();
    const h = ed.addHold(1490, 1010, 0)!;
    expect(ed.getNote(h)).toMatchObject({ t: 1000, type: 'hold', dur: 500 });
    const t = ed.addHold(3000, 3040, 1)!;
    expect(ed.getNote(t)).toMatchObject({ t: 3000, type: 'tap' });
    expect(ed.addHold(1200, 1700, 0)).toBeNull(); // starts inside the existing hold
  });

  it('removes notes and the selection, ignoring unknown ids', () => {
    const ed = new ChartEditor(sample(), () => 0);
    expect(ed.removeNotes([999])).toBe(0);
    ed.selectAll();
    expect(ed.deleteSelection()).toBe(3);
    expect(ed.notes).toHaveLength(0);
    expect(ed.selection.size).toBe(0);
    ed.undo();
    expect(ed.notes).toHaveLength(3);
  });
});

describe('ChartEditor: moving and editing', () => {
  it('moves notes as one undo step, clamped to t >= 0 and lanes 0..3', () => {
    const ed = new ChartEditor(sample(), () => 0);
    ed.selectAll();
    expect(ed.moveSelection(-5000, 2)).toBe(true);
    expect(ed.notes.map((n) => [n.t, n.lane])).toEqual([[0, 0], [500, 1], [1500, 3]]);
    expect(ed.moveSelection(0, 5)).toBe(false); // lane 3 already at the edge
    ed.undo();
    expect(ed.toChart().notes).toEqual(sample().notes);
  });

  it('snappedDelta lands the anchor on the grid', () => {
    const ed = make();
    expect(ed.snappedDelta(500, 130)).toBe(125);
    expect(ed.snappedDelta(500, 40)).toBe(0);
  });

  it('nudges by one grid step and by 10 ms without snap', () => {
    const ed = new ChartEditor(sample(), () => 0);
    const first = ed.notes[0].id;
    ed.selectOnly([first]);
    ed.nudgeSelection(1);
    expect(ed.getNote(first)!.t).toBe(625);
    ed.nudgeSelection(-1);
    ed.nudgeSelection(-1);
    expect(ed.getNote(first)!.t).toBe(375);
    ed.setSnapEnabled(false);
    ed.nudgeSelection(1);
    expect(ed.getNote(first)!.t).toBe(385);
    ed.clearSelection();
    expect(ed.nudgeSelection(1)).toBe(false);
  });

  it('resizes holds, turning taps into holds and short holds into taps', () => {
    const ed = new ChartEditor(sample(), () => 0);
    const [tap, hold] = ed.notes.map((n) => n.id);
    expect(ed.resizeNote(tap, 760)).toBe(true);
    expect(ed.getNote(tap)).toMatchObject({ type: 'hold', dur: 250 });
    expect(ed.resizeNote(hold, 1020)).toBe(true);
    expect(ed.getNote(hold)).toMatchObject({ type: 'tap' });
    expect(ed.resizeNote(hold, 1000)).toBe(false);
    expect(ed.resizeNote(12345, 1)).toBe(false);
  });

  it('toggles type, mirrors and quantizes the selection', () => {
    const ed = make();
    ed.setSnapEnabled(false);
    const a = ed.addTap(503, 0)!;
    ed.setSnapEnabled(true);
    ed.selectOnly([a]);
    ed.toggleTypeOfSelection();
    expect(ed.getNote(a)).toMatchObject({ type: 'hold', dur: 500 });
    ed.mirrorSelection();
    expect(ed.getNote(a)!.lane).toBe(3);
    expect(ed.quantizeSelection()).toBe(true);
    expect(ed.getNote(a)).toMatchObject({ t: 500, dur: 500 });
    expect(ed.quantizeSelection()).toBe(false);
    ed.toggleTypeOfSelection();
    expect(ed.getNote(a)).toEqual({ id: a, t: 500, lane: 3, type: 'tap' });
    ed.clearSelection();
    expect(ed.toggleTypeOfSelection()).toBe(false);
    expect(ed.mirrorSelection()).toBe(false);
  });

  it('copies, pastes at a time and duplicates after the selection', () => {
    const ed = new ChartEditor(sample(), () => 0);
    expect(ed.paste(0)).toEqual([]);
    ed.selectOnly(ed.notes.slice(0, 2).map((n) => n.id));
    expect(ed.copySelection()).toBe(2);
    const pasted = ed.paste(4010);
    expect(pasted.map((id) => ed.getNote(id))).toMatchObject([
      { t: 4000, lane: 0, type: 'tap' },
      { t: 4500, lane: 1, type: 'hold', dur: 500 },
    ]);
    expect([...ed.selection]).toEqual(pasted);
    const dup = ed.duplicateSelection();
    // Selection spans 4000..5000 → shifted by the span plus the lane gap rounded up to grid steps.
    expect(dup.map((id) => ed.getNote(id)!.t)).toEqual([5125, 5625]);
    expect(ed.validate().issues.filter((i) => i.severity === 'error')).toEqual([]);
    ed.undo();
    ed.undo();
    expect(ed.notes).toHaveLength(3);
  });
});

describe('ChartEditor: selection, meta, history and events', () => {
  it('manages the selection and prunes deleted notes', () => {
    const ed = new ChartEditor(sample(), () => 0);
    const [a, b] = ed.notes.map((n) => n.id);
    ed.selectOnly([a, 999]);
    expect([...ed.selection]).toEqual([a]);
    ed.toggleSelected(b);
    ed.toggleSelected(a);
    expect([...ed.selection]).toEqual([b]);
    ed.addToSelection([a]);
    expect(ed.selectedNotes().map((n) => n.id)).toEqual([a, b]);
    ed.removeNotes([b]);
    expect([...ed.selection]).toEqual([a]);
  });

  it('edits meta (merging bursts of the same field) and synth audio', () => {
    let now = 0;
    const ed = new ChartEditor(undefined, () => now);
    ed.setMeta({ title: 'N' }, 'title');
    now = 100;
    ed.setMeta({ title: 'Ne' }, 'title');
    now = 200;
    ed.setMeta({ title: 'Neon' }, 'title');
    ed.setMeta({ seed: 7, style: 'chill' });
    expect(ed.meta.audio).toEqual({ type: 'synth', seed: 7, style: 'chill' });
    ed.undo();
    expect(ed.meta.title).toBe('Neon');
    ed.undo();
    expect(ed.meta.title).toBe('Untitled');
    expect(ed.redo()).toBe(true);
    expect(ed.meta.title).toBe('Neon');
  });

  it('bpm and offset drive the snap grid', () => {
    const ed = make();
    ed.setMeta({ bpm: 150, offsetMs: 40 });
    ed.setDivision(4);
    expect(ed.snap(400)).toBe(440);
    ed.setMeta({ bpm: 0 }); // invalid while typing: grid falls back to 120 bpm
    expect(ed.grid.bpm).toBe(120);
  });

  it('notifies listeners with the change kind and can unsubscribe', () => {
    const ed = make();
    const fn = vi.fn();
    const off = ed.onChange(fn);
    ed.addTap(0, 0);
    ed.setDivision(8);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(['doc', 'selection', 'settings']);
    off();
    ed.undo();
    expect(fn).toHaveBeenCalledTimes(3);
    expect(ed.undo()).toBe(false);
    expect(ed.redo()).toBe(true);
    expect(ed.redo()).toBe(false);
  });
});

describe('ChartEditor: validation, import and export', () => {
  it('validates live and caches per document version', () => {
    const ed = make();
    const v0 = ed.validate();
    expect(v0.chart).toBeNull();
    expect(ed.validate()).toBe(v0);
    ed.addTap(500, 0);
    const v1 = ed.validate();
    expect(v1).not.toBe(v0);
    expect(v1.chart?.notes).toHaveLength(1);
  });

  it('exports canonical JSON that parseChart accepts, and refuses invalid charts', () => {
    const ed = new ChartEditor(sample(), () => 0);
    const text = ed.exportJson();
    expect(parseChart(JSON.parse(text))).toEqual(sample());
    ed.setSnapEnabled(false);
    expect(ed.addTap(1550, 1)).not.toBeNull(); // only 50 ms after the hold ends (needs > 60)
    expect(ed.validate().badIds.size).toBe(2);
    expect(() => ed.exportJson()).toThrow(ChartError);
  });

  it('imports valid JSON (auto-sorted) as one undoable step', () => {
    const ed = make();
    ed.addTap(0, 0);
    const c = sample();
    c.notes.reverse();
    const r = ed.importJson(JSON.stringify(c));
    expect(r.valid).toBe(true);
    expect(ed.toChart()).toEqual(sample());
    ed.undo();
    expect(ed.notes).toHaveLength(1);
  });

  it('imports broken charts leniently and rejects non-charts', () => {
    const ed = make();
    const bad = sample() as unknown as { notes: unknown[] };
    bad.notes.push({ t: 1100, lane: 1, type: 'tap' }, { t: -5, lane: 9 });
    const r = ed.importJson(JSON.stringify(bad));
    expect(r.valid).toBe(false);
    expect(r.message).toMatch(/1 unreadable/);
    expect(ed.notes).toHaveLength(4);
    expect(ed.validate().chart).toBeNull();
    expect(() => ed.importJson('{nope')).toThrow(/not valid JSON/);
    expect(() => ed.importJson('[1,2]')).toThrow(/not a BeatPilot chart/);
  });

  it('newChart resets to defaults (undoable)', () => {
    const ed = new ChartEditor(sample(), () => 0);
    ed.newChart();
    expect(ed.notes).toHaveLength(0);
    expect(ed.meta.title).toBe('Untitled');
    ed.undo();
    expect(ed.meta.title).toBe('Sample');
  });
});
