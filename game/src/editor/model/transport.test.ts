import { describe, expect, it } from 'vitest';
import { Transport } from './transport';

function setup() {
  let now = 10;
  const tr = new Transport(() => now);
  return { tr, advance: (s: number) => { now += s; }, now: () => now };
}

describe('Transport', () => {
  it('reports the cursor while stopped and advances while playing', () => {
    const { tr, advance } = setup();
    tr.cursorMs = 2000;
    expect(tr.position()).toBe(2000);
    const when = tr.play(undefined, 0.1);
    expect(when).toBeCloseTo(10.1);
    expect(tr.playing).toBe(true);
    expect(tr.position()).toBeCloseTo(1900); // still in the lead-in
    advance(0.6);
    expect(tr.position()).toBeCloseTo(2500);
  });

  it('stop keeps the position as the new cursor, or rewinds', () => {
    const { tr, advance } = setup();
    tr.play(1000);
    advance(1);
    tr.stop();
    expect(tr.playing).toBe(false);
    expect(tr.cursorMs).toBeCloseTo(2000);
    tr.play();
    advance(1);
    tr.stop(true);
    expect(tr.cursorMs).toBeCloseTo(2000);
    tr.stop(); // no-op when stopped
    expect(tr.position()).toBeCloseTo(2000);
  });

  it('seek moves the cursor and restarts playback from there', () => {
    const { tr, advance } = setup();
    tr.seek(-50);
    expect(tr.cursorMs).toBe(0);
    tr.play(0);
    advance(1);
    tr.seek(5000);
    expect(tr.position()).toBeCloseTo(5000);
    advance(0.5);
    expect(tr.position()).toBeCloseTo(5500);
  });

  it('auto-stops at the end and honours the rate', () => {
    const { tr, advance } = setup();
    tr.rate = 2;
    tr.play(0, 0, 3000);
    advance(1);
    expect(tr.tick()).toBe(false);
    expect(tr.position()).toBeCloseTo(2000);
    advance(1);
    expect(tr.tick()).toBe(true);
    expect(tr.playing).toBe(false);
    expect(tr.cursorMs).toBe(3000);
    expect(tr.tick()).toBe(false);
  });
});
