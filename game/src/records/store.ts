// Personal records: per-chart best score / accuracy / rank / full combo / max combo / play count /
// last played, persisted to localStorage.
//
// Robustness rules (same spirit as settings.ts):
// - every storage access is wrapped in try/catch; when storage is missing, throws on access or
//   rejects writes (quota), the store keeps working purely in memory (`persistent === false`);
// - the stored blob carries a schema `version` and is migrated forward on load; corrupt data is
//   sanitized field by field and unknown future versions are ignored (never overwritten blindly);
// - the blob is size-capped (entries per player + serialized bytes), evicting least recently played
//   charts first.
//
// Human plays and AI plays (autoplay / vision / rl / anything else) are stored in separate buckets,
// so a perfect autoplay run never overwrites the player's own personal best.

import type { Judgment, Replay, ScoreState } from '../core/types';

export type PlayerId = Replay['player'] | (string & {});

export interface RecordCounts {
  PERFECT: number;
  GREAT: number;
  GOOD: number;
  MISS: number;
}

export interface ChartRecord {
  chartId: string;
  /** Best score ever (0..1_000_000). */
  bestScore: number;
  /** Best accuracy ever (0..100). Tracked independently of bestScore. */
  bestAccuracy: number;
  /** Rank of the best-score play. */
  bestRank: string;
  /** Judgment counts of the best-score play. */
  bestCounts: RecordCounts;
  /** True once any play of this chart was a FULL COMBO. */
  fullCombo: boolean;
  /** Highest max combo over all plays. */
  maxCombo: number;
  playCount: number;
  /** Epoch ms of the first / most recent submitted play. */
  firstPlayed: number;
  lastPlayed: number;
}

export interface SubmitResult {
  /** True when this play's score is strictly higher than the previous best (or the first play). */
  isNewBest: boolean;
  /** Snapshot of the record before this play, or null on the first play. */
  previousBest: ChartRecord | null;
  /** The updated record. */
  record: ChartRecord;
  /** Finer-grained "new" flags, handy for result-screen badges. */
  improved: { score: boolean; accuracy: boolean; maxCombo: boolean; firstFullCombo: boolean };
}

/** Minimal Storage subset (window.localStorage satisfies it). */
export interface RecordStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface RecordStoreOptions {
  /** Storage backend. Default: globalThis.localStorage (if accessible). `null` = memory only. */
  storage?: RecordStorage | null;
  /** Storage key. Default RECORDS_STORAGE_KEY. */
  key?: string;
  /** Max charts kept per player bucket. Default 500. */
  maxChartsPerPlayer?: number;
  /** Max serialized size in characters. Default 200_000 (~400 KB UTF-16, well under 5 MB quota). */
  maxBytes?: number;
  /** Clock for lastPlayed/firstPlayed. Default Date.now. */
  now?: () => number;
}

export const RECORDS_STORAGE_KEY = 'beatpilot.records';
export const RECORDS_SCHEMA_VERSION = 2;
export const HUMAN_PLAYER = 'human';

/** Persisted blob, current schema (v2). */
export interface RecordsBlobV2 {
  version: 2;
  /** player id -> chartId -> record. */
  players: Record<string, Record<string, ChartRecord>>;
}

/**
 * Legacy v1 blob (human only, short field names). Kept so early builds' data survives:
 * `{ version: 1, records: { [chartId]: { score, accuracy, rank, fc, maxCombo, plays, last } } }`.
 * A blob without `version` but with `records` is treated as v1.
 */
export interface RecordsBlobV1 {
  version: 1;
  records: Record<
    string,
    { score?: number; accuracy?: number; rank?: string; fc?: boolean; maxCombo?: number; plays?: number; last?: number }
  >;
}

const JUDGMENTS: Judgment[] = ['PERFECT', 'GREAT', 'GOOD', 'MISS'];
const RANK_RE = /^[SABCD]$/;
const MAX_SCORE = 1_000_000;

function finite(v: unknown, fallback: number, min = -Infinity, max = Infinity): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}
function int(v: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  return Math.round(finite(v, fallback, min, max));
}
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Rank by accuracy per SPEC §4 (1e-9 tolerance). */
export function rankForAccuracy(acc: number): string {
  const t = 1e-9;
  if (acc + t >= 95) return 'S';
  if (acc + t >= 90) return 'A';
  if (acc + t >= 80) return 'B';
  if (acc + t >= 70) return 'C';
  return 'D';
}

function emptyCounts(): RecordCounts {
  return { PERFECT: 0, GREAT: 0, GOOD: 0, MISS: 0 };
}

function sanitizeCounts(v: unknown): RecordCounts {
  const c = emptyCounts();
  if (!isObj(v)) return c;
  for (const j of JUDGMENTS) c[j] = int(v[j], 0);
  return c;
}

/** Coerce arbitrary data into a valid ChartRecord, or null when unusable. */
export function sanitizeRecord(chartId: string, v: unknown): ChartRecord | null {
  if (!isObj(v) || typeof chartId !== 'string' || chartId === '') return null;
  const playCount = int(v.playCount, 0);
  if (playCount < 1) return null;
  const bestAccuracy = finite(v.bestAccuracy, 0, 0, 100);
  const lastPlayed = int(v.lastPlayed, 0);
  return {
    chartId,
    bestScore: int(v.bestScore, 0, 0, MAX_SCORE),
    bestAccuracy,
    bestRank: typeof v.bestRank === 'string' && RANK_RE.test(v.bestRank) ? v.bestRank : rankForAccuracy(bestAccuracy),
    bestCounts: sanitizeCounts(v.bestCounts),
    fullCombo: v.fullCombo === true,
    maxCombo: int(v.maxCombo, 0),
    playCount,
    firstPlayed: Math.min(int(v.firstPlayed, lastPlayed), lastPlayed),
    lastPlayed,
  };
}

function emptyBlob(): RecordsBlobV2 {
  return { version: 2, players: {} };
}

function migrateV1(v1: Record<string, unknown>): RecordsBlobV2 {
  const out = emptyBlob();
  const human: Record<string, ChartRecord> = {};
  const recs = isObj(v1.records) ? v1.records : {};
  for (const [id, r] of Object.entries(recs)) {
    if (!isObj(r)) continue;
    const rec = sanitizeRecord(id, {
      bestScore: r.score,
      bestAccuracy: r.accuracy,
      bestRank: r.rank,
      fullCombo: r.fc,
      maxCombo: r.maxCombo,
      playCount: r.plays ?? 1,
      lastPlayed: r.last,
      firstPlayed: r.last,
    });
    if (rec) human[id] = rec;
  }
  if (Object.keys(human).length) out.players[HUMAN_PLAYER] = human;
  return out;
}

function sanitizeV2(v: Record<string, unknown>): RecordsBlobV2 {
  const out = emptyBlob();
  if (!isObj(v.players)) return out;
  for (const [player, charts] of Object.entries(v.players)) {
    if (!isObj(charts) || player === '') continue;
    const bucket: Record<string, ChartRecord> = {};
    for (const [id, r] of Object.entries(charts)) {
      const rec = sanitizeRecord(id, r);
      if (rec) bucket[id] = rec;
    }
    if (Object.keys(bucket).length) out.players[player] = bucket;
  }
  return out;
}

export type MigrationOutcome =
  | { status: 'ok'; blob: RecordsBlobV2; migratedFrom: number | null }
  | { status: 'future'; version: number }
  | { status: 'invalid' };

/**
 * Parse + migrate a raw stored blob to the current schema.
 * - `future`: written by a newer build; caller should not overwrite it.
 * - `invalid`: unparseable / not an object; caller starts fresh.
 */
export function migrateRecords(raw: unknown): MigrationOutcome {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return { status: 'invalid' };
    }
  }
  if (!isObj(data)) return { status: 'invalid' };
  const version = data.version === undefined && 'records' in data ? 1 : data.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { status: 'invalid' };
  if (version > RECORDS_SCHEMA_VERSION) return { status: 'future', version };
  if (version === 1) return { status: 'ok', blob: migrateV1(data), migratedFrom: 1 };
  return { status: 'ok', blob: sanitizeV2(data), migratedFrom: null };
}

function defaultStorage(): RecordStorage | null {
  try {
    const ls = (globalThis as { localStorage?: RecordStorage }).localStorage;
    if (!ls) return null;
    // Probe: some browsers expose localStorage but throw on use (privacy mode).
    const probe = '__beatpilot_probe__';
    ls.setItem(probe, '1');
    ls.removeItem?.(probe);
    return ls;
  } catch {
    return null;
  }
}

function cloneRecord(r: ChartRecord): ChartRecord {
  return { ...r, bestCounts: { ...r.bestCounts } };
}

export function isAiPlayer(player: string): boolean {
  return player !== HUMAN_PLAYER;
}

export class RecordStore {
  private blob: RecordsBlobV2 = emptyBlob();
  private readonly storage: RecordStorage | null;
  private readonly key: string;
  private readonly maxCharts: number;
  private readonly maxBytes: number;
  private readonly clock: () => number;
  /** When a newer build's data is in storage we never write over it. */
  private readOnly = false;
  private _persistent: boolean;
  private _lastError: string | null = null;
  private listeners = new Set<() => void>();

  constructor(opts: RecordStoreOptions = {}) {
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.key = opts.key ?? RECORDS_STORAGE_KEY;
    this.maxCharts = Math.max(1, Math.floor(opts.maxChartsPerPlayer ?? 500));
    this.maxBytes = Math.max(256, Math.floor(opts.maxBytes ?? 200_000));
    this.clock = opts.now ?? Date.now;
    this._persistent = this.storage !== null;
    this.load();
  }

  /** False when running memory-only (no storage, storage failure, or newer-schema data present). */
  get persistent(): boolean {
    return this._persistent && !this.readOnly;
  }

  /** Last storage error message (for debugging / a settings-screen hint). */
  get lastError(): string | null {
    return this._lastError;
  }

  /** Re-read from storage (e.g. after another tab wrote). Memory state is replaced. */
  load(): void {
    this.blob = emptyBlob();
    this.readOnly = false;
    if (!this.storage) return;
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.key);
    } catch (e) {
      this.fail(e);
      return;
    }
    if (raw === null) return;
    const res = migrateRecords(raw);
    if (res.status === 'future') {
      this.readOnly = true;
      this._lastError = `records schema v${res.version} is newer than supported v${RECORDS_SCHEMA_VERSION}`;
      return;
    }
    if (res.status === 'ok') {
      this.blob = res.blob;
      this.enforceCaps();
      if (res.migratedFrom !== null) this.save();
    }
  }

  /** Get a copy of the record for (chart, player); null if never played. */
  get(chartId: string, player: PlayerId = HUMAN_PLAYER): ChartRecord | null {
    const r = this.blob.players[player]?.[chartId];
    return r ? cloneRecord(r) : null;
  }

  /** Best record of any AI player for a chart (highest score; ties → more recent). */
  getBestAi(chartId: string): (ChartRecord & { player: string }) | null {
    let best: (ChartRecord & { player: string }) | null = null;
    for (const [player, bucket] of Object.entries(this.blob.players)) {
      if (!isAiPlayer(player)) continue;
      const r = bucket[chartId];
      if (!r) continue;
      if (!best || r.bestScore > best.bestScore || (r.bestScore === best.bestScore && r.lastPlayed > best.lastPlayed)) {
        best = { ...cloneRecord(r), player };
      }
    }
    return best;
  }

  /** All records of a player, most recently played first. */
  list(player: PlayerId = HUMAN_PLAYER): ChartRecord[] {
    return Object.values(this.blob.players[player] ?? {})
      .map(cloneRecord)
      .sort((a, b) => b.lastPlayed - a.lastPlayed || a.chartId.localeCompare(b.chartId));
  }

  /** Player ids that have at least one record. */
  players(): string[] {
    return Object.keys(this.blob.players).sort();
  }

  /** Aggregate stats for a player (for a profile / song-select header). */
  summary(player: PlayerId = HUMAN_PLAYER): {
    charts: number;
    totalPlays: number;
    fullCombos: number;
    averageBestAccuracy: number;
    ranks: Record<string, number>;
  } {
    const recs = Object.values(this.blob.players[player] ?? {});
    const ranks: Record<string, number> = { S: 0, A: 0, B: 0, C: 0, D: 0 };
    let plays = 0;
    let fc = 0;
    let acc = 0;
    for (const r of recs) {
      plays += r.playCount;
      if (r.fullCombo) fc++;
      acc += r.bestAccuracy;
      ranks[r.bestRank] = (ranks[r.bestRank] ?? 0) + 1;
    }
    return {
      charts: recs.length,
      totalPlays: plays,
      fullCombos: fc,
      averageBestAccuracy: recs.length ? acc / recs.length : 0,
      ranks,
    };
  }

  /**
   * Record a finished play. `rank` / `fullCombo` come from ScoreKeeper.rank()/fullCombo().
   * Invalid numbers in `score` are clamped; an empty chartId throws.
   */
  submitResult(chartId: string, player: PlayerId, score: ScoreState, rank: string, fullCombo: boolean): SubmitResult {
    if (typeof chartId !== 'string' || chartId === '') throw new Error('submitResult: chartId required');
    const p = typeof player === 'string' && player !== '' ? player : HUMAN_PLAYER;
    const now = int(this.clock(), 0);
    const s = int(score?.score, 0, 0, MAX_SCORE);
    const acc = finite(score?.accuracy, 0, 0, 100);
    const combo = int(score?.maxCombo, 0);
    const counts = sanitizeCounts(score?.counts);
    const r = typeof rank === 'string' && RANK_RE.test(rank) ? rank : rankForAccuracy(acc);
    const fc = fullCombo === true;

    const bucket = (this.blob.players[p] ??= {});
    const prev = bucket[chartId];
    const previousBest = prev ? cloneRecord(prev) : null;

    let record: ChartRecord;
    let improved: SubmitResult['improved'];
    if (!prev) {
      record = {
        chartId,
        bestScore: s,
        bestAccuracy: acc,
        bestRank: r,
        bestCounts: counts,
        fullCombo: fc,
        maxCombo: combo,
        playCount: 1,
        firstPlayed: now,
        lastPlayed: now,
      };
      improved = { score: true, accuracy: true, maxCombo: true, firstFullCombo: fc };
    } else {
      const newScore = s > prev.bestScore;
      improved = {
        score: newScore,
        accuracy: acc > prev.bestAccuracy,
        maxCombo: combo > prev.maxCombo,
        firstFullCombo: fc && !prev.fullCombo,
      };
      record = {
        chartId,
        bestScore: newScore ? s : prev.bestScore,
        bestAccuracy: Math.max(acc, prev.bestAccuracy),
        bestRank: newScore ? r : prev.bestRank,
        bestCounts: newScore ? counts : { ...prev.bestCounts },
        fullCombo: prev.fullCombo || fc,
        maxCombo: Math.max(combo, prev.maxCombo),
        playCount: prev.playCount + 1,
        firstPlayed: prev.firstPlayed,
        lastPlayed: Math.max(now, prev.lastPlayed),
      };
    }
    bucket[chartId] = record;
    this.enforceCaps(p, chartId);
    this.save();
    this.emit();
    return { isNewBest: improved.score, previousBest, record: cloneRecord(record), improved };
  }

  /** Delete one chart's record (one player, or every player when omitted). */
  remove(chartId: string, player?: PlayerId): void {
    for (const [p, bucket] of Object.entries(this.blob.players)) {
      if (player !== undefined && p !== player) continue;
      delete bucket[chartId];
      if (!Object.keys(bucket).length) delete this.blob.players[p];
    }
    this.save();
    this.emit();
  }

  /** Wipe all records (or one player's). */
  clear(player?: PlayerId): void {
    if (player === undefined) this.blob = emptyBlob();
    else delete this.blob.players[player];
    this.save();
    this.emit();
  }

  /** Serialized current-schema JSON (backup / "export records" button). */
  exportJson(): string {
    return JSON.stringify(this.blob);
  }

  /**
   * Import a backup (any supported schema version). `merge` keeps the better of each field;
   * otherwise the import replaces everything. Returns false if the data is unusable.
   */
  importJson(json: string, merge = true): boolean {
    const res = migrateRecords(json);
    if (res.status !== 'ok') return false;
    if (!merge) this.blob = res.blob;
    else {
      for (const [p, bucket] of Object.entries(res.blob.players)) {
        const mine = (this.blob.players[p] ??= {});
        for (const [id, inc] of Object.entries(bucket)) mine[id] = mine[id] ? mergeRecords(mine[id], inc) : inc;
      }
    }
    this.enforceCaps();
    this.save();
    this.emit();
    return true;
  }

  /** Subscribe to changes (submit/remove/clear/import). Returns unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---------------------------------------------------------------- internals

  private emit(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        /* a listener must not break the store */
      }
    }
  }

  private fail(e: unknown): void {
    this._persistent = false;
    this._lastError = e instanceof Error ? e.message : String(e);
  }

  /** Records sorted least recently played first, across all players (for byte-cap eviction). */
  private evictionOrder(): Array<[string, ChartRecord]> {
    const all: Array<[string, ChartRecord]> = [];
    for (const [p, bucket] of Object.entries(this.blob.players)) for (const r of Object.values(bucket)) all.push([p, r]);
    return all.sort((a, b) => a[1].lastPlayed - b[1].lastPlayed || a[1].chartId.localeCompare(b[1].chartId));
  }

  private drop(player: string, chartId: string): void {
    const bucket = this.blob.players[player];
    if (!bucket) return;
    delete bucket[chartId];
    if (!Object.keys(bucket).length) delete this.blob.players[player];
  }

  /** Apply caps; the just-submitted record (keepPlayer/keepId) is never evicted. */
  private enforceCaps(keepPlayer?: string, keepId?: string): void {
    for (const [p, bucket] of Object.entries(this.blob.players)) {
      const recs = Object.values(bucket).sort((a, b) => a.lastPlayed - b.lastPlayed || a.chartId.localeCompare(b.chartId));
      let excess = recs.length - this.maxCharts;
      for (const r of recs) {
        if (excess <= 0) break;
        if (p === keepPlayer && r.chartId === keepId) continue;
        this.drop(p, r.chartId);
        excess--;
      }
    }
    this.shrinkTo(this.maxBytes, keepPlayer, keepId);
  }

  /** Evict oldest records until the serialized blob fits in `limit` characters. */
  private shrinkTo(limit: number, keepPlayer?: string, keepId?: string): void {
    let size = JSON.stringify(this.blob).length;
    if (size <= limit) return;
    for (const [p, r] of this.evictionOrder()) {
      if (size <= limit) break;
      if (p === keepPlayer && r.chartId === keepId) continue;
      this.drop(p, r.chartId);
      size = JSON.stringify(this.blob).length;
    }
  }

  private save(): void {
    if (!this.storage || this.readOnly) return;
    let json = JSON.stringify(this.blob);
    // Quota errors: evict the oldest half repeatedly and retry a few times, then give up (memory only).
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        this.storage.setItem(this.key, json);
        this._persistent = true;
        this._lastError = null;
        return;
      } catch (e) {
        this.fail(e);
        if (this.evictionOrder().length <= 1) return;
        this.shrinkTo(Math.floor(json.length / 2));
        json = JSON.stringify(this.blob);
      }
    }
  }
}

/** Field-wise best-of merge of two records for the same chart/player. */
export function mergeRecords(a: ChartRecord, b: ChartRecord): ChartRecord {
  const best = b.bestScore > a.bestScore ? b : a;
  return {
    chartId: a.chartId,
    bestScore: best.bestScore,
    bestAccuracy: Math.max(a.bestAccuracy, b.bestAccuracy),
    bestRank: best.bestRank,
    bestCounts: { ...best.bestCounts },
    fullCombo: a.fullCombo || b.fullCombo,
    maxCombo: Math.max(a.maxCombo, b.maxCombo),
    playCount: Math.max(a.playCount, b.playCount),
    firstPlayed: Math.min(a.firstPlayed, b.firstPlayed),
    lastPlayed: Math.max(a.lastPlayed, b.lastPlayed),
  };
}
