import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Replay } from '../core/types';
import {
  ReplayError, ReplayPlayer, ReplayRecorder, downloadReplay, parseReplay, replayFileName,
} from './replay';

const replay: Replay = {
  chartId: 'neon-drive',
  player: 'autoplay',
  events: [
    { t: 100, lane: 0, down: true },
    { t: 160, lane: 0, down: false },
    { t: 200, lane: 1, down: true },
    { t: 200, lane: 2, down: true },
    { t: 500, lane: 1, down: false },
    { t: 500, lane: 2, down: false },
  ],
};

describe('ReplayPlayer', () => {
  it('returns each event once, as time advances', () => {
    const p = new ReplayPlayer(replay);
    expect(p.poll(50)).toEqual([]);
    expect(p.poll(100)).toEqual([replay.events[0]]);
    expect(p.poll(100)).toEqual([]);
    expect(p.poll(250)).toEqual(replay.events.slice(1, 4));
    expect(p.done).toBe(false);
    expect(p.poll(10_000)).toEqual(replay.events.slice(4));
    expect(p.done).toBe(true);
    expect(p.endTime).toBe(500);
  });

  it('sorts unsorted input without mutating it', () => {
    const shuffled: Replay = { ...replay, events: [...replay.events].reverse() };
    const before = JSON.stringify(shuffled);
    const p = new ReplayPlayer(shuffled);
    expect(p.poll(1000).map((e) => e.t)).toEqual([100, 160, 200, 200, 500, 500]);
    expect(JSON.stringify(shuffled)).toBe(before);
  });

  it('supports seek, backward time and reset', () => {
    const p = new ReplayPlayer(replay);
    p.seek(160);
    expect(p.poll(300)).toEqual(replay.events.slice(2, 4));
    expect(p.poll(150)).toEqual([]); // time jumped back: re-positioned, nothing new
    expect(p.poll(200)).toEqual(replay.events.slice(1, 4));
    p.reset();
    expect(p.poll(100)).toEqual([replay.events[0]]);
  });

  it('handles many polls efficiently', () => {
    const events = Array.from({ length: 50_000 }, (_, i) => ({
      t: i * 2, lane: (i % 4) as 0 | 1 | 2 | 3, down: i % 8 < 4,
    }));
    const p = new ReplayPlayer({ chartId: 'x', player: 'rl', events });
    let n = 0;
    for (let now = 0; now <= 100_000; now += 16) n += p.poll(now).length;
    expect(n).toBe(events.length);
  });
});

describe('ReplayRecorder', () => {
  it('records events into a sorted replay snapshot', () => {
    const rec = new ReplayRecorder();
    rec.record({ t: 20, lane: 1, down: true });
    rec.record({ t: 10, lane: 0, down: true });
    expect(rec.length).toBe(2);
    const r = rec.toReplay('song', 'human');
    expect(r).toEqual({
      chartId: 'song', player: 'human',
      events: [{ t: 10, lane: 0, down: true }, { t: 20, lane: 1, down: true }],
    });
    rec.record({ t: 30, lane: 1, down: false });
    expect(r.events).toHaveLength(2); // snapshot is independent
    rec.clear();
    expect(rec.toReplay('song').events).toEqual([]);
  });
});

describe('parseReplay', () => {
  it('accepts objects and JSON strings, round-trips', () => {
    expect(parseReplay(replay)).toEqual(replay);
    expect(parseReplay(JSON.stringify(replay))).toEqual(replay);
  });

  it('strips unknown fields and sorts events', () => {
    const r = parseReplay({
      chartId: 'a', player: 'vision', extra: 1,
      events: [{ t: 5, lane: 3, down: false, x: 1 }, { t: 1, lane: 3, down: true }],
    });
    expect(r).toEqual({
      chartId: 'a', player: 'vision',
      events: [{ t: 1, lane: 3, down: true }, { t: 5, lane: 3, down: false }],
    });
  });

  it.each([
    ['{not json', /invalid JSON/],
    [null, /object/],
    [[], /object/],
    [{ player: 'human', events: [] }, /chartId/],
    [{ chartId: '', player: 'human', events: [] }, /chartId/],
    [{ chartId: 'a', player: 'bot', events: [] }, /player/],
    [{ chartId: 'a', player: 'human' }, /events must be an array/],
    [{ chartId: 'a', player: 'human', events: [1] }, /events\[0\] must be an object/],
    [{ chartId: 'a', player: 'human', events: [{ t: 'x', lane: 0, down: true }] }, /\.t/],
    [{ chartId: 'a', player: 'human', events: [{ t: NaN, lane: 0, down: true }] }, /\.t/],
    [{ chartId: 'a', player: 'human', events: [{ t: 1, lane: 4, down: true }] }, /\.lane/],
    [{ chartId: 'a', player: 'human', events: [{ t: 1, lane: 1.5, down: true }] }, /\.lane/],
    [{ chartId: 'a', player: 'human', events: [{ t: 1, lane: 0, down: 1 }] }, /\.down/],
  ])('rejects invalid input %#', (input, msg) => {
    expect(() => parseReplay(input)).toThrow(ReplayError);
    expect(() => parseReplay(input)).toThrow(msg);
  });
});

describe('downloadReplay', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds a safe default filename', () => {
    expect(replayFileName(replay)).toBe('neon-drive.autoplay.replay.json');
    expect(replayFileName({ ...replay, chartId: 'a/b c' })).toBe('a_b_c.autoplay.replay.json');
  });

  it('creates a JSON blob, clicks a temporary link and revokes the URL', async () => {
    vi.useFakeTimers();
    let blob: Blob | undefined;
    const create = vi.fn((b: Blob) => { blob = b; return 'blob:fake'; });
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    let clicked: HTMLAnchorElement | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked = this;
    });

    downloadReplay(replay);

    expect(clicked?.download).toBe('neon-drive.autoplay.replay.json');
    expect(clicked?.href).toBe('blob:fake');
    expect(clicked?.isConnected).toBe(false);
    expect(blob?.type).toBe('application/json');
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:fake');
    vi.useRealTimers();
    expect(parseReplay(await blob!.text())).toEqual(replay);
  });
});
