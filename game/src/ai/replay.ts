// Replay playback, recording, validation and download (SPEC §7 `*.replay.json`).

import type { InputEvent, Lane, Replay } from '../core/types';
import { compareEvents } from './autoplay';

const PLAYERS: readonly Replay['player'][] = ['human', 'autoplay', 'vision', 'rl'];

/** Thrown by {@link parseReplay} when input is not a valid replay. */
export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

/** Stable sort of events by time (releases before presses at equal times). */
function sortEvents(events: readonly InputEvent[]): InputEvent[] {
  return events.map((e) => ({ t: e.t, lane: e.lane, down: e.down })).sort(compareEvents);
}

/**
 * Feeds a replay's events to the game as the clock advances.
 * `poll(now)` returns every event with `t <= now` not yet returned. Uses a cursor, so each poll
 * is O(new events); backward time jumps (seek/restart) re-position via binary search.
 */
export class ReplayPlayer {
  readonly replay: Replay;
  private readonly events: InputEvent[];
  private cursor = 0;
  private lastNow = -Infinity;

  constructor(replay: Replay) {
    this.replay = replay;
    this.events = sortEvents(replay.events);
  }

  poll(now: number): InputEvent[] {
    if (now < this.lastNow) this.seek(now);
    this.lastNow = now;
    const start = this.cursor;
    const evs = this.events;
    while (this.cursor < evs.length && evs[this.cursor].t <= now) this.cursor++;
    return start === this.cursor ? [] : evs.slice(start, this.cursor);
  }

  /** Positions playback so the next poll returns events with `t > ms`. */
  seek(ms: number): void {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.events[mid].t <= ms) lo = mid + 1;
      else hi = mid;
    }
    this.cursor = lo;
    this.lastNow = ms;
  }

  /** Restarts from the beginning (next poll returns everything up to `now`). */
  reset(): void {
    this.cursor = 0;
    this.lastNow = -Infinity;
  }

  /** True once every event has been returned. */
  get done(): boolean {
    return this.cursor >= this.events.length;
  }

  /** Time of the last event (0 for an empty replay). */
  get endTime(): number {
    return this.events.length ? this.events[this.events.length - 1].t : 0;
  }
}

/** Collects live input events (e.g. from KeyboardInput) into a Replay. */
export class ReplayRecorder {
  private readonly events: InputEvent[] = [];

  record(e: InputEvent): void {
    this.events.push({ t: e.t, lane: e.lane, down: e.down });
  }

  clear(): void {
    this.events.length = 0;
  }

  get length(): number {
    return this.events.length;
  }

  /** Snapshot of the recording, sorted by time. The recorder keeps recording afterwards. */
  toReplay(chartId: string, player: Replay['player'] = 'human'): Replay {
    return { chartId, player, events: sortEvents(this.events) };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validates untrusted replay data (a parsed object or a JSON string) and returns a clean Replay
 * with events sorted by time. Throws {@link ReplayError} describing the first problem found.
 */
export function parseReplay(json: unknown): Replay {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch (err) {
      throw new ReplayError(`invalid JSON: ${(err as Error).message}`);
    }
  }
  if (!isRecord(data)) throw new ReplayError('replay must be an object');
  const { chartId, player, events } = data;
  if (typeof chartId !== 'string' || chartId.length === 0) {
    throw new ReplayError('chartId must be a non-empty string');
  }
  if (typeof player !== 'string' || !PLAYERS.includes(player as Replay['player'])) {
    throw new ReplayError(`player must be one of ${PLAYERS.join(', ')}`);
  }
  if (!Array.isArray(events)) throw new ReplayError('events must be an array');

  const clean: InputEvent[] = events.map((e: unknown, i) => {
    if (!isRecord(e)) throw new ReplayError(`events[${i}] must be an object`);
    const { t, lane, down } = e;
    if (typeof t !== 'number' || !Number.isFinite(t)) {
      throw new ReplayError(`events[${i}].t must be a finite number`);
    }
    if (typeof lane !== 'number' || !Number.isInteger(lane) || lane < 0 || lane > 3) {
      throw new ReplayError(`events[${i}].lane must be an integer 0..3`);
    }
    if (typeof down !== 'boolean') throw new ReplayError(`events[${i}].down must be a boolean`);
    return { t, lane: lane as Lane, down };
  });

  return { chartId, player: player as Replay['player'], events: clean.sort(compareEvents) };
}

/** Default download name: `<chartId>.<player>.replay.json` (unsafe filename chars replaced). */
export function replayFileName(replay: Replay): string {
  const safe = replay.chartId.replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${safe}.${replay.player}.replay.json`;
}

/** Triggers a browser download of `replay` as pretty-printed JSON. */
export function downloadReplay(replay: Replay, filename: string = replayFileName(replay)): void {
  const blob = new Blob([JSON.stringify(replay, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    // Revoke asynchronously: some browsers need the URL alive until the click is processed.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
