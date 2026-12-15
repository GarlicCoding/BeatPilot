// Undo/redo stack for editor commands.

import type { EditorDoc } from './doc';
import type { Command } from './commands';

export class History {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  /** Commands executed within this window (ms) may merge (see Command.merge). */
  mergeWindowMs = 1000;
  private lastAt = -Infinity;
  /** Incremented on every change (execute/undo/redo); handy for dirty tracking. */
  version = 0;

  constructor(
    private readonly doc: EditorDoc,
    readonly limit = 500,
    private readonly now: () => number = () => Date.now(),
  ) {}

  execute(cmd: Command): void {
    cmd.do(this.doc);
    const t = this.now();
    const top = this.undoStack[this.undoStack.length - 1];
    const merged = top !== undefined && t - this.lastAt <= this.mergeWindowMs && top.merge?.(cmd) === true;
    if (!merged) {
      this.undoStack.push(cmd);
      if (this.undoStack.length > this.limit) this.undoStack.shift();
    }
    this.lastAt = t;
    this.redoStack = [];
    this.version++;
  }

  undo(): Command | null {
    const cmd = this.undoStack.pop();
    if (!cmd) return null;
    cmd.undo(this.doc);
    this.redoStack.push(cmd);
    this.lastAt = -Infinity;
    this.version++;
    return cmd;
  }

  redo(): Command | null {
    const cmd = this.redoStack.pop();
    if (!cmd) return null;
    cmd.do(this.doc);
    this.undoStack.push(cmd);
    this.lastAt = -Infinity;
    this.version++;
    return cmd;
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  get undoLabel(): string | null { return this.undoStack[this.undoStack.length - 1]?.label ?? null; }
  get redoLabel(): string | null { return this.redoStack[this.redoStack.length - 1]?.label ?? null; }
  get size(): number { return this.undoStack.length; }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.lastAt = -Infinity;
    this.version++;
  }
}
