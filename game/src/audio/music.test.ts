import { describe, expect, it } from 'vitest';
import type { Chart, Note } from '../core/types';
import {
  buildSongEvents, chordDegreeAt, firstEventAtOrAfter, hashString, laneMidi, midiToFreq, mulberry32,
  songContext, STYLES,
} from './music';

function chart(over: Partial<Chart['meta']> = {}, notes: Note[] = []): Chart {
  return {
    version: 1,
    meta: {
      id: 'test', title: 'Test', artist: 'x', bpm: 120, offsetMs: 0, level: 3, lengthMs: 8000,
      audio: { type: 'synth', seed: 7, style: 'electro' }, ...over,
    },
    notes,
  };
}

const NOTES: Note[] = [
  { t: 500, lane: 0, type: 'tap' },
  { t: 1000, lane: 1, type: 'tap' },
  { t: 1000, lane: 2, type: 'tap' },
  { t: 1500, lane: 3, type: 'hold', dur: 750 },
  { t: 3000, lane: 2, type: 'tap' },
];

describe('helpers', () => {
  it('mulberry32 is deterministic and in [0,1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
    expect(mulberry32(1)()).not.toBe(mulberry32(2)());
  });

  it('hashString is stable', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
  });

  it('midiToFreq', () => {
    expect(midiToFreq(69)).toBeCloseTo(440);
    expect(midiToFreq(81)).toBeCloseTo(880);
  });
});

describe('songContext', () => {
  it('falls back to electro for unknown styles and to an id hash for file audio', () => {
    expect(songContext(chart({ audio: { type: 'synth', seed: 1, style: 'nope' } })).styleName).toBe('electro');
    const f = songContext(chart({ audio: { type: 'file', src: 'a.ogg' } }));
    expect(f.styleName).toBe('electro');
    expect(f.rootMidi).toBeGreaterThanOrEqual(40);
    expect(f.rootMidi).toBeLessThan(52);
  });

  it('extends end past the last note when lengthMs is too short', () => {
    const c = songContext(chart({ lengthMs: 1000 }, [{ t: 2000, lane: 0, type: 'hold', dur: 500 }]));
    expect(c.endMs).toBeGreaterThanOrEqual(2500);
  });

  it('chord changes every bar following the progression (also before offset)', () => {
    const c = songContext(chart({ offsetMs: 100 }));
    expect(c.barMs).toBe(2000);
    expect(chordDegreeAt(c, 100)).toBe(c.progression[0]);
    expect(chordDegreeAt(c, 2099)).toBe(c.progression[0]);
    expect(chordDegreeAt(c, 2100)).toBe(c.progression[1]);
    expect(chordDegreeAt(c, 99)).toBe(c.progression[c.progression.length - 1]);
  });

  it('lane pitches ascend across lanes within a chord', () => {
    const c = songContext(chart());
    const m = [0, 1, 2, 3].map((l) => laneMidi(c, l as 0 | 1 | 2 | 3, 0));
    for (let i = 1; i < 4; i++) expect(m[i]).toBeGreaterThan(m[i - 1]);
    expect(m[3] - m[0]).toBe(12); // lane 3 = octave of lane 0
  });
});

describe('buildSongEvents', () => {
  it('is deterministic: same chart ⇒ identical events', () => {
    expect(buildSongEvents(chart({}, NOTES))).toEqual(buildSongEvents(chart({}, NOTES)));
  });

  it('different seeds give different music', () => {
    const pitches = (seed: number) => buildSongEvents(chart({ audio: { type: 'synth', seed, style: 'electro' } }, NOTES))
      .filter((e) => e.voice !== 'kick' && e.voice !== 'hat').map((e) => e.freqs.join());
    const base = pitches(1).join('|');
    const differs = [2, 3, 4, 5, 6].some((s) => pitches(s).join('|') !== base);
    expect(differs).toBe(true);
  });

  it('is sorted by time', () => {
    const ev = buildSongEvents(chart({ offsetMs: 37 }, NOTES));
    for (let i = 1; i < ev.length; i++) expect(ev[i].t).toBeGreaterThanOrEqual(ev[i - 1].t);
  });

  it('kick on every beat, hat on every off-beat, all within [0, end)', () => {
    const ev = buildSongEvents(chart({ lengthMs: 4000 }));
    const kicks = ev.filter((e) => e.voice === 'kick').map((e) => e.t);
    expect(kicks).toEqual([0, 500, 1000, 1500, 2000, 2500, 3000, 3500]);
    const hats = ev.filter((e) => e.voice === 'hat').map((e) => e.t);
    for (const k of kicks) expect(hats).toContain(k + 250);
    for (const e of ev) {
      expect(e.t).toBeGreaterThanOrEqual(0);
      expect(e.t).toBeLessThan(4000);
    }
  });

  it('respects offsetMs and never emits negative times', () => {
    const kicks = buildSongEvents(chart({ offsetMs: 700, lengthMs: 2000 })).filter((e) => e.voice === 'kick').map((e) => e.t);
    expect(kicks).toEqual([200, 700, 1200, 1700]);
    const neg = buildSongEvents(chart({ offsetMs: -200, lengthMs: 1500 })).filter((e) => e.voice === 'kick').map((e) => e.t);
    expect(neg).toEqual([300, 800, 1300]);
  });

  it('one pluck per note with the note lane, a pad per hold with chord + duration', () => {
    const ev = buildSongEvents(chart({}, NOTES));
    const plucks = ev.filter((e) => e.voice === 'pluck');
    expect(plucks.map((p) => [p.t, p.lane])).toEqual(NOTES.map((n) => [n.t, n.lane]));
    const pads = ev.filter((e) => e.voice === 'pad');
    expect(pads).toHaveLength(1);
    expect(pads[0]).toMatchObject({ t: 1500, dur: 750, lane: 3 });
    expect(pads[0].freqs).toHaveLength(3);
  });

  it('lowers gain of simultaneous notes so chords do not clip', () => {
    const plucks = buildSongEvents(chart({}, NOTES)).filter((e) => e.voice === 'pluck');
    const single = plucks.find((p) => p.t === 500)!;
    const chordNote = plucks.find((p) => p.t === 1000)!;
    expect(chordNote.gain).toBeLessThan(single.gain);
    for (const e of buildSongEvents(chart({}, NOTES))) {
      expect(e.gain).toBeGreaterThan(0);
      expect(e.gain).toBeLessThanOrEqual(1);
    }
  });

  it('style controls waveforms', () => {
    for (const style of Object.keys(STYLES)) {
      const ev = buildSongEvents(chart({ audio: { type: 'synth', seed: 3, style } }, NOTES));
      expect(ev.find((e) => e.voice === 'pluck')!.wave).toBe(STYLES[style].pluckWave);
    }
  });

  it('scales to long songs (10 min @ 180 bpm) quickly', () => {
    const notes: Note[] = [];
    for (let t = 1000; t < 600000; t += 167) notes.push({ t, lane: ((t / 167) % 4 | 0) as 0 | 1 | 2 | 3, type: 'tap' });
    const t0 = performance.now();
    const ev = buildSongEvents(chart({ bpm: 180, lengthMs: 600000 }, notes));
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(ev.length).toBeGreaterThan(notes.length);
  });
});

describe('firstEventAtOrAfter', () => {
  it('binary searches sorted events', () => {
    const ev = buildSongEvents(chart({ lengthMs: 4000 }));
    for (const ms of [0, 1, 250, 999, 1000, 3999, 5000]) {
      const i = firstEventAtOrAfter(ev, ms);
      expect(ev.findIndex((e) => e.t >= ms) === -1 ? ev.length : ev.findIndex((e) => e.t >= ms)).toBe(i);
    }
  });
});
