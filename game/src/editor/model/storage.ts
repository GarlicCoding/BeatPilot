// Draft autosave to localStorage. Every access is wrapped in try/catch: storage can be disabled
// (private mode, sandboxed iframes) or full, and the editor must keep working without it.

import type { Chart } from '../../core/types';
import { looseChart } from './doc';

export const DRAFT_KEY = 'beatpilot.editor.draft.v1';

export interface DraftPrefs {
  division?: number;
  pxPerMs?: number;
  scrollMs?: number;
}

export interface Draft {
  chart: Chart;
  prefs: DraftPrefs;
  savedAt: number;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function saveDraft(storage: StorageLike | null, chart: Chart, prefs: DraftPrefs = {}, now = Date.now()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DRAFT_KEY, JSON.stringify({ chart, prefs, savedAt: now }));
    return true;
  } catch {
    return false;
  }
}

export function loadDraft(storage: StorageLike | null): Draft | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { chart?: unknown; prefs?: unknown; savedAt?: unknown };
    const loose = looseChart(v.chart);
    if (!loose) return null;
    const p = (typeof v.prefs === 'object' && v.prefs !== null ? v.prefs : {}) as Record<string, unknown>;
    const prefs: DraftPrefs = {};
    if (typeof p.division === 'number') prefs.division = p.division;
    if (typeof p.pxPerMs === 'number') prefs.pxPerMs = p.pxPerMs;
    if (typeof p.scrollMs === 'number') prefs.scrollMs = p.scrollMs;
    return { chart: loose.chart, prefs, savedAt: typeof v.savedAt === 'number' ? v.savedAt : 0 };
  } catch {
    return null;
  }
}

export function clearDraft(storage: StorageLike | null): void {
  try {
    storage?.removeItem(DRAFT_KEY);
  } catch {
    // ignore
  }
}
