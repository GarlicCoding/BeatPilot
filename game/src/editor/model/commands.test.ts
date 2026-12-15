import { describe, expect, it } from 'vitest';
import {
  AddNotesCommand, RemoveNotesCommand, ReplaceDocCommand, SetMetaCommand, UpdateNotesCommand,
} from './commands';
import { defaultMeta, type EditorDoc } from './doc';
import { History } from './history';

function doc(): EditorDoc {
  return {
    meta: defaultMeta(),
    notes: [
      { id: 1, t: 0, lane: 0, type: 'tap' },
      { id: 2, t: 500, lane: 1, type: 'hold', dur: 250 },
    ],
  };
}

const snapshot = (d: EditorDoc) => JSON.parse(JSON.stringify(d));

describe('commands', () => {
  it('AddNotes adds sorted and undo removes', () => {
    const d = doc();
    const before = snapshot(d);
    const c = new AddNotesCommand([{ id: 3, t: 250, lane: 2, type: 'tap' }]);
    c.do(d);
    expect(d.notes.map((n) => n.id)).toEqual([1, 3, 2]);
    c.undo(d);
    expect(d).toEqual(before);
    expect(c.label).toBe('Add tap');
  });

  it('AddNotes rejects duplicate ids', () => {
    expect(() => new AddNotesCommand([{ id: 1, t: 9, lane: 0, type: 'tap' }]).do(doc())).toThrow(/duplicate/);
  });

  it('AddNotes does not alias caller objects', () => {
    const d = doc();
    const n = { id: 3, t: 250, lane: 2 as const, type: 'tap' as const };
    new AddNotesCommand([n]).do(d);
    n.t = 9999;
    expect(d.notes.find((x) => x.id === 3)!.t).toBe(250);
  });

  it('RemoveNotes restores identical notes', () => {
    const d = doc();
    const before = snapshot(d);
    const c = new RemoveNotesCommand([2]);
    c.do(d);
    expect(d.notes.map((n) => n.id)).toEqual([1]);
    c.undo(d);
    expect(d).toEqual(before);
  });

  it('UpdateNotes swaps versions and re-sorts', () => {
    const d = doc();
    const before = snapshot(d);
    const c = new UpdateNotesCommand([{ id: 1, t: 1000, lane: 3, type: 'tap' }], 'Move');
    c.do(d);
    expect(d.notes.map((n) => n.id)).toEqual([2, 1]);
    expect(d.notes[1]).toEqual({ id: 1, t: 1000, lane: 3, type: 'tap' });
    c.undo(d);
    expect(d).toEqual(before);
  });

  it('UpdateNotes throws on unknown ids', () => {
    expect(() => new UpdateNotesCommand([{ id: 42, t: 0, lane: 0, type: 'tap' }]).do(doc())).toThrow();
  });

  it('SetMeta round-trips and merges same-field edits', () => {
    const d = doc();
    const a = new SetMetaCommand({ ...d.meta, title: 'A' }, 'title');
    const b = new SetMetaCommand({ ...d.meta, title: 'AB' }, 'title');
    const other = new SetMetaCommand({ ...d.meta, bpm: 140 }, 'bpm');
    a.do(d);
    expect(a.merge(b)).toBe(true);
    expect(a.merge(other)).toBe(false);
    a.do(d);
    expect(d.meta.title).toBe('AB');
    a.undo(d);
    expect(d.meta.title).toBe('Untitled');
  });

  it('ReplaceDoc swaps the whole document', () => {
    const d = doc();
    const before = snapshot(d);
    const c = new ReplaceDocCommand({ meta: { ...defaultMeta(), title: 'New' }, notes: [] });
    c.do(d);
    expect(d.notes).toEqual([]);
    expect(d.meta.title).toBe('New');
    c.undo(d);
    expect(d).toEqual(before);
  });
});

describe('History', () => {
  it('undo / redo walk the stack and redo clears on new commands', () => {
    const d = doc();
    const h = new History(d);
    expect(h.canUndo).toBe(false);
    h.execute(new AddNotesCommand([{ id: 3, t: 900, lane: 0, type: 'tap' }]));
    h.execute(new RemoveNotesCommand([1]));
    expect(d.notes.map((n) => n.id)).toEqual([2, 3]);
    expect(h.undoLabel).toBe('Delete note');
    h.undo();
    expect(d.notes.map((n) => n.id)).toEqual([1, 2, 3]);
    h.undo();
    expect(d.notes.map((n) => n.id)).toEqual([1, 2]);
    expect(h.undo()).toBeNull();
    h.redo();
    expect(d.notes.map((n) => n.id)).toEqual([1, 2, 3]);
    expect(h.canRedo).toBe(true);
    h.execute(new RemoveNotesCommand([3]));
    expect(h.canRedo).toBe(false);
    expect(h.redo()).toBeNull();
  });

  it('merges within the time window only', () => {
    let now = 0;
    const d = doc();
    const h = new History(d, 500, () => now);
    h.execute(new SetMetaCommand({ ...d.meta, title: 'a' }, 'title'));
    now = 300;
    h.execute(new SetMetaCommand({ ...d.meta, title: 'ab' }, 'title'));
    expect(h.size).toBe(1);
    now = 5000;
    h.execute(new SetMetaCommand({ ...d.meta, title: 'abc' }, 'title'));
    expect(h.size).toBe(2);
    h.undo();
    expect(d.meta.title).toBe('ab');
    h.undo();
    expect(d.meta.title).toBe('Untitled');
  });

  it('enforces the size limit and bumps version', () => {
    const d = doc();
    const h = new History(d, 3);
    for (let i = 0; i < 5; i++) h.execute(new AddNotesCommand([{ id: 10 + i, t: 2000 + i * 100, lane: 0, type: 'tap' }]));
    expect(h.size).toBe(3);
    expect(h.version).toBe(5);
    h.clear();
    expect(h.canUndo).toBe(false);
  });
});
