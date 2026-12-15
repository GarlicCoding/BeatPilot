// Undoable editing commands (command pattern). Each command mutates an EditorDoc in `do` and
// restores it exactly in `undo`. Commands are pure data + logic, no DOM.

import type { ChartMeta } from '../../core/types';
import { cloneMeta, cloneNote, sortNotes, type EditorDoc, type EditorNote } from './doc';

export interface Command {
  readonly label: string;
  do(doc: EditorDoc): void;
  undo(doc: EditorDoc): void;
  /**
   * Optionally absorb a command executed right after this one (e.g. typing in a meta field),
   * so a single undo reverts the whole burst. Returns true if merged.
   */
  merge?(next: Command): boolean;
}

function removeIds(doc: EditorDoc, ids: ReadonlySet<number>): void {
  doc.notes = doc.notes.filter((n) => !ids.has(n.id));
}

/** Add notes (with pre-assigned unique ids). */
export class AddNotesCommand implements Command {
  readonly label: string;
  private readonly notes: EditorNote[];
  constructor(notes: EditorNote[], label?: string) {
    this.notes = notes.map(cloneNote);
    this.label = label ?? (notes.length === 1 ? `Add ${notes[0].type}` : `Add ${notes.length} notes`);
  }
  do(doc: EditorDoc): void {
    const existing = new Set(doc.notes.map((n) => n.id));
    for (const n of this.notes) {
      if (existing.has(n.id)) throw new Error(`duplicate note id ${n.id}`);
      doc.notes.push(cloneNote(n));
    }
    sortNotes(doc.notes);
  }
  undo(doc: EditorDoc): void {
    removeIds(doc, new Set(this.notes.map((n) => n.id)));
  }
}

/** Remove notes by id; remembers them so undo restores identical notes (same ids). */
export class RemoveNotesCommand implements Command {
  readonly label: string;
  private readonly ids: Set<number>;
  private removed: EditorNote[] = [];
  constructor(ids: Iterable<number>) {
    this.ids = new Set(ids);
    this.label = this.ids.size === 1 ? 'Delete note' : `Delete ${this.ids.size} notes`;
  }
  do(doc: EditorDoc): void {
    this.removed = doc.notes.filter((n) => this.ids.has(n.id)).map(cloneNote);
    removeIds(doc, this.ids);
  }
  undo(doc: EditorDoc): void {
    for (const n of this.removed) doc.notes.push(cloneNote(n));
    sortNotes(doc.notes);
  }
}

/**
 * Replace notes (matched by id) with new versions: used for move, resize and type changes.
 * `before` is captured from the doc at execution time, so undo is exact.
 */
export class UpdateNotesCommand implements Command {
  readonly label: string;
  private readonly after: EditorNote[];
  private before: EditorNote[] = [];
  constructor(after: EditorNote[], label = 'Edit notes') {
    this.after = after.map(cloneNote);
    this.label = label;
  }
  private apply(doc: EditorDoc, notes: EditorNote[]): void {
    const byId = new Map(notes.map((n) => [n.id, n]));
    doc.notes = doc.notes.map((n) => (byId.has(n.id) ? cloneNote(byId.get(n.id)!) : n));
    sortNotes(doc.notes);
  }
  do(doc: EditorDoc): void {
    const ids = new Set(this.after.map((n) => n.id));
    this.before = doc.notes.filter((n) => ids.has(n.id)).map(cloneNote);
    if (this.before.length !== ids.size) throw new Error('UpdateNotesCommand: unknown note id');
    this.apply(doc, this.after);
  }
  undo(doc: EditorDoc): void {
    this.apply(doc, this.before);
  }
}

/** Change chart metadata. Consecutive edits of the same field merge into one undo step. */
export class SetMetaCommand implements Command {
  readonly label: string;
  private next: ChartMeta;
  private prev: ChartMeta | null = null;
  readonly field: string;
  constructor(next: ChartMeta, field = 'meta') {
    this.next = cloneMeta(next);
    this.field = field;
    this.label = `Edit ${field}`;
  }
  do(doc: EditorDoc): void {
    if (!this.prev) this.prev = cloneMeta(doc.meta);
    doc.meta = cloneMeta(this.next);
  }
  undo(doc: EditorDoc): void {
    if (this.prev) doc.meta = cloneMeta(this.prev);
  }
  merge(next: Command): boolean {
    if (!(next instanceof SetMetaCommand) || next.field !== this.field || this.field === 'meta') return false;
    this.next = cloneMeta(next.next);
    return true;
  }
}

/** Replace the whole document (import, new chart). */
export class ReplaceDocCommand implements Command {
  readonly label: string;
  private readonly next: EditorDoc;
  private prev: EditorDoc | null = null;
  constructor(next: EditorDoc, label = 'Replace chart') {
    this.next = { meta: cloneMeta(next.meta), notes: next.notes.map(cloneNote) };
    this.label = label;
  }
  do(doc: EditorDoc): void {
    this.prev = { meta: cloneMeta(doc.meta), notes: doc.notes.map(cloneNote) };
    doc.meta = cloneMeta(this.next.meta);
    doc.notes = sortNotes(this.next.notes.map(cloneNote));
  }
  undo(doc: EditorDoc): void {
    if (!this.prev) return;
    doc.meta = cloneMeta(this.prev.meta);
    doc.notes = this.prev.notes.map(cloneNote);
  }
}
