import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InputEvent } from '../core/types';
import { KeyboardInput, laneFromClientX, laneFromLogicalX } from './keyboard';

class FakeClock {
  t = 0;
  now(): number {
    return this.t;
  }
}

function key(type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(e);
  return e;
}

/** jsdom lacks PointerEvent in some versions; build a MouseEvent with pointer fields. */
function pointer(el: HTMLElement, type: string, pointerId: number, clientX: number, pointerType = 'touch'): void {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
  Object.defineProperty(e, 'pointerId', { value: pointerId });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  el.dispatchEvent(e);
}

describe('lane mapping', () => {
  it('maps logical x to lanes, snapping outside lanes to edges', () => {
    expect(laneFromLogicalX(0)).toBe(0);
    expect(laneFromLogicalX(80)).toBe(0);
    expect(laneFromLogicalX(159.9)).toBe(0);
    expect(laneFromLogicalX(160)).toBe(1);
    expect(laneFromLogicalX(250)).toBe(2);
    expect(laneFromLogicalX(399)).toBe(3);
    expect(laneFromLogicalX(480)).toBe(3);
  });
  it('maps client x through a scaled element rect', () => {
    const rect = { left: 100, width: 240 }; // half scale
    expect(laneFromClientX(100 + 45, rect)).toBe(0); // logical 90
    expect(laneFromClientX(100 + 85, rect)).toBe(1); // logical 170
    expect(laneFromClientX(0, { left: 0, width: 0 })).toBe(0);
  });
});

describe('KeyboardInput', () => {
  let clock: FakeClock;
  let input: KeyboardInput;
  let events: InputEvent[];

  beforeEach(() => {
    clock = new FakeClock();
    input = new KeyboardInput(window, clock, undefined, { latencyCorrection: false });
    events = [];
    input.onEvent((e) => events.push(e));
  });
  afterEach(() => input.dispose());

  it('emits down/up with clock time for mapped codes', () => {
    clock.t = 1000;
    const e = key('keydown', 'KeyF');
    clock.t = 1100;
    key('keyup', 'KeyF');
    expect(events).toEqual([
      { t: 1000, lane: 1, down: true },
      { t: 1100, lane: 1, down: false },
    ]);
    expect(e.defaultPrevented).toBe(true);
  });

  it('tracks pressed state', () => {
    key('keydown', 'KeyK');
    expect(input.pressed).toEqual([false, false, false, true]);
    key('keyup', 'KeyK');
    expect(input.pressed).toEqual([false, false, false, false]);
  });

  it('ignores repeats, unmapped keys and modifier shortcuts', () => {
    key('keydown', 'KeyD');
    key('keydown', 'KeyD', { repeat: true });
    key('keydown', 'KeyD'); // duplicate without repeat flag also ignored
    key('keydown', 'KeyA');
    const ctrl = key('keydown', 'KeyJ', { ctrlKey: true });
    expect(events).toHaveLength(1);
    expect(ctrl.defaultPrevented).toBe(false);
  });

  it('releases all lanes on blur and on hidden page', () => {
    key('keydown', 'KeyD');
    key('keydown', 'KeyJ');
    clock.t = 500;
    window.dispatchEvent(new Event('blur'));
    expect(events.slice(2)).toEqual([
      { t: 500, lane: 0, down: false },
      { t: 500, lane: 2, down: false },
    ]);
    expect(input.pressed.every((p) => !p)).toBe(true);
    key('keyup', 'KeyD'); // late keyup after blur: no duplicate event
    expect(events).toHaveLength(4);

    key('keydown', 'KeyF');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(events.at(-1)).toEqual({ t: 500, lane: 1, down: false });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('supports custom keys and runtime remapping', () => {
    input.dispose();
    input = new KeyboardInput(window, clock, ['KeyA', 'KeyS', 'KeyL', 'Semicolon'], { latencyCorrection: false });
    events = [];
    input.onEvent((e) => events.push(e));
    key('keydown', 'Semicolon');
    expect(events).toEqual([{ t: 0, lane: 3, down: true }]);
    input.setKeys(['KeyQ', 'KeyW', 'KeyO', 'KeyP']); // releases held lane
    expect(events.at(-1)).toEqual({ t: 0, lane: 3, down: false });
    key('keydown', 'KeyO');
    expect(events.at(-1)).toEqual({ t: 0, lane: 2, down: true });
    expect(() => input.setKeys(['KeyQ', 'KeyQ', 'KeyO', 'KeyP'])).toThrow();
  });

  it('unsubscribe and dispose stop events', () => {
    const extra: InputEvent[] = [];
    const off = input.onEvent((e) => extra.push(e));
    off();
    key('keydown', 'KeyD');
    expect(extra).toHaveLength(0);
    input.dispose();
    expect(events.at(-1)).toEqual({ t: 0, lane: 0, down: false }); // released on dispose
    const n = events.length;
    key('keydown', 'KeyF');
    expect(events).toHaveLength(n);
  });

  it('corrects for handler latency using event.timeStamp', () => {
    input.dispose();
    let perf = 0;
    input = new KeyboardInput(window, clock, undefined, { perfNow: () => perf });
    events = [];
    input.onEvent((e) => events.push(e));
    clock.t = 2000;
    const mk = (ts: number) => {
      const e = new KeyboardEvent('keydown', { code: 'KeyD', cancelable: true });
      Object.defineProperty(e, 'timeStamp', { value: ts });
      return e;
    };
    perf = 5012;
    window.dispatchEvent(mk(5000)); // 12 ms late handler
    expect(events[0].t).toBe(1988);
    key('keyup', 'KeyD');
    perf = 1e12;
    window.dispatchEvent(mk(5000)); // implausible (different clock domain) -> no correction
    expect(events[2].t).toBe(2000);
  });
});

describe('KeyboardInput pointer zones', () => {
  let clock: FakeClock;
  let input: KeyboardInput;
  let events: InputEvent[];
  let el: HTMLDivElement;

  beforeEach(() => {
    clock = new FakeClock();
    el = document.createElement('div');
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 240, height: 360, right: 240, bottom: 360, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.body.appendChild(el);
    input = new KeyboardInput(window, clock, undefined, { latencyCorrection: false, pointerTarget: el });
    events = [];
    input.onEvent((e) => events.push(e));
  });
  afterEach(() => {
    input.dispose();
    el.remove();
  });

  it('maps touches to lanes on a scaled element and supports multitouch', () => {
    expect(el.style.touchAction).toBe('none');
    pointer(el, 'pointerdown', 1, 50); // logical 100 -> lane 0
    pointer(el, 'pointerdown', 2, 190); // logical 380 -> lane 3
    clock.t = 30;
    pointer(el, 'pointerup', 1, 999); // release goes to the lane it pressed, not where it ended
    pointer(el, 'pointercancel', 2, 0);
    expect(events).toEqual([
      { t: 0, lane: 0, down: true },
      { t: 0, lane: 3, down: true },
      { t: 30, lane: 0, down: false },
      { t: 30, lane: 3, down: false },
    ]);
  });

  it('merges keyboard and pointer holds on the same lane', () => {
    key('keydown', 'KeyF');
    pointer(el, 'pointerdown', 7, 100); // logical 200 -> lane 1
    key('keyup', 'KeyF');
    expect(input.pressed[1]).toBe(true);
    pointer(el, 'pointerup', 7, 100);
    expect(events.map((e) => e.down)).toEqual([true, false]);
  });

  it('ignores non-primary mouse buttons and stray pointerups', () => {
    const e = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100, button: 2 });
    Object.defineProperty(e, 'pointerId', { value: 1 });
    Object.defineProperty(e, 'pointerType', { value: 'mouse' });
    el.dispatchEvent(e);
    pointer(el, 'pointerup', 42, 100);
    expect(events).toHaveLength(0);
  });

  it('detachPointer releases active touches', () => {
    pointer(el, 'pointerdown', 3, 130); // logical 260 -> lane 2
    input.detachPointer();
    expect(events.at(-1)).toEqual({ t: 0, lane: 2, down: false });
    pointer(el, 'pointerdown', 4, 130);
    expect(events).toHaveLength(2);
  });
});
