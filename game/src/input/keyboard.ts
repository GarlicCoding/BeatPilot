// Keyboard + touch/pointer input for the 4 lanes.
//
// - Keys are matched by KeyboardEvent.code (layout independent: "KeyD" is the same physical key on
//   QWERTY/AZERTY/Dvorak), auto-repeat keydowns are ignored.
// - Each event is timestamped in song ms via clock.now(). Optionally the delay between the OS event
//   (event.timeStamp) and our handler running (performance.now()) is subtracted, so a busy main
//   thread does not make presses look late.
// - Pointer zones: a pointer pressed on the provided element is mapped to the lane under it using
//   the logical playfield layout (SPEC §5), so the canvas can be scaled freely.
// - A lane can be held by several sources (a key + a finger); down/up events are emitted only on
//   the first press and last release. Everything is released on window blur / page hide so no
//   lane gets stuck "down".

import rules from '../../../spec/rules.json';
import type { InputEvent, Lane } from '../core/types';

const LANES = rules.lanes;
const PF = rules.playfield;

/** Corrections larger than this are treated as clock-domain mismatch and ignored. */
const MAX_LATENCY_CORRECTION_MS = 100;

export interface KeyboardInputOptions {
  /** Element whose area is mapped to lanes for touch/mouse/pen input (usually the canvas). */
  pointerTarget?: HTMLElement | null;
  /** Subtract (performance.now() - event.timeStamp) from timestamps. Default true. */
  latencyCorrection?: boolean;
  /** Injectable high-resolution clock in the event.timeStamp domain (tests). */
  perfNow?: () => number;
}

type Source = string; // "key:KeyD" | "ptr:7"

/**
 * Map an x coordinate in logical playfield pixels (0..480) to a lane. Positions left/right of the
 * lanes snap to the nearest edge lane, which makes touch play forgiving on small screens.
 */
export function laneFromLogicalX(x: number): Lane {
  const i = Math.floor((x - PF.laneX0) / PF.laneWidth);
  return Math.min(LANES - 1, Math.max(0, i)) as Lane;
}

/** Map a client-space x coordinate to a lane given the element's bounding rect. */
export function laneFromClientX(clientX: number, rect: { left: number; width: number }): Lane {
  if (rect.width <= 0) return 0;
  return laneFromLogicalX(((clientX - rect.left) / rect.width) * PF.width);
}

export class KeyboardInput {
  /** Current down state per lane (true while any source holds it). */
  readonly pressed: boolean[] = new Array<boolean>(LANES).fill(false);

  private keys: string[];
  private readonly listeners = new Set<(e: InputEvent) => void>();
  /** Active sources per lane. */
  private readonly holders: Set<Source>[] = Array.from({ length: LANES }, () => new Set<Source>());
  /** Which lane each pointer id is holding. */
  private readonly pointerLane = new Map<number, Lane>();
  private readonly latencyCorrection: boolean;
  private readonly perfNow: () => number;
  private pointerTarget: HTMLElement | null = null;
  private disposed = false;

  constructor(
    private readonly target: Window,
    private readonly clock: { now(): number },
    keys: string[] = rules.defaultKeys,
    opts: KeyboardInputOptions = {},
  ) {
    this.keys = KeyboardInput.checkKeys(keys);
    this.latencyCorrection = opts.latencyCorrection ?? true;
    this.perfNow =
      opts.perfNow ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));

    target.addEventListener('keydown', this.onKeyDown);
    target.addEventListener('keyup', this.onKeyUp);
    target.addEventListener('blur', this.onBlur);
    target.document?.addEventListener('visibilitychange', this.onVisibility);
    if (opts.pointerTarget) this.attachPointer(opts.pointerTarget);
  }

  /** Subscribe to lane press/release events. Returns an unsubscribe function. */
  onEvent(cb: (e: InputEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Change the key mapping at runtime (e.g. after settings change). Releases all lanes. */
  setKeys(keys: string[]): void {
    const next = KeyboardInput.checkKeys(keys);
    this.releaseAll();
    this.keys = next;
  }

  /** Start mapping pointer (touch/mouse/pen) presses on `el` to lanes; replaces any previous one. */
  attachPointer(el: HTMLElement): void {
    this.detachPointer();
    this.pointerTarget = el;
    el.addEventListener('pointerdown', this.onPointerDown);
    el.addEventListener('pointerup', this.onPointerUp);
    el.addEventListener('pointercancel', this.onPointerUp);
    el.addEventListener('lostpointercapture', this.onPointerUp);
    // Prevent browser gestures (scroll/zoom) from stealing touches during play.
    el.style.touchAction = 'none';
  }

  detachPointer(): void {
    const el = this.pointerTarget;
    if (!el) return;
    for (const id of [...this.pointerLane.keys()]) this.releaseSource(`ptr:${id}`, this.clock.now());
    this.pointerLane.clear();
    el.removeEventListener('pointerdown', this.onPointerDown);
    el.removeEventListener('pointerup', this.onPointerUp);
    el.removeEventListener('pointercancel', this.onPointerUp);
    el.removeEventListener('lostpointercapture', this.onPointerUp);
    this.pointerTarget = null;
  }

  /** Release every held lane, emitting up events at the current clock time. */
  releaseAll(): void {
    const t = this.clock.now();
    for (let lane = 0; lane < LANES; lane++) {
      if (this.holders[lane].size === 0) continue;
      this.holders[lane].clear();
      this.setLane(lane as Lane, false, t);
    }
    this.pointerLane.clear();
  }

  /** Remove all listeners. Held lanes are released first so consumers see matching up events. */
  dispose(): void {
    if (this.disposed) return;
    this.releaseAll();
    this.detachPointer();
    this.target.removeEventListener('keydown', this.onKeyDown);
    this.target.removeEventListener('keyup', this.onKeyUp);
    this.target.removeEventListener('blur', this.onBlur);
    this.target.document?.removeEventListener('visibilitychange', this.onVisibility);
    this.listeners.clear();
    this.disposed = true;
  }

  // ---------------------------------------------------------------- handlers

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    const lane = this.keys.indexOf(e.code);
    if (lane < 0) return;
    // Leave browser/OS shortcuts (Ctrl+F, Cmd+K...) alone.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (e.repeat) return;
    this.holdSource(lane as Lane, `key:${e.code}`, this.stamp(e));
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    const lane = this.keys.indexOf(e.code);
    if (lane < 0) return;
    e.preventDefault();
    this.releaseSource(`key:${e.code}`, this.stamp(e));
  };

  private readonly onBlur = (): void => this.releaseAll();

  private readonly onVisibility = (): void => {
    if (this.target.document?.visibilityState === 'hidden') this.releaseAll();
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    const el = this.pointerTarget;
    if (!el) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return; // primary button only
    e.preventDefault();
    // Capture so the matching pointerup arrives even if the finger slides off the canvas.
    try {
      el.setPointerCapture?.(e.pointerId);
    } catch {
      /* capture is best-effort (fails for synthetic events) */
    }
    if (this.pointerLane.has(e.pointerId)) return;
    const lane = laneFromClientX(e.clientX, el.getBoundingClientRect());
    this.pointerLane.set(e.pointerId, lane);
    this.holdSource(lane, `ptr:${e.pointerId}`, this.stamp(e));
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (!this.pointerLane.has(e.pointerId)) return;
    this.pointerLane.delete(e.pointerId);
    this.releaseSource(`ptr:${e.pointerId}`, this.stamp(e));
  };

  // ---------------------------------------------------------------- internals

  /** Song-time timestamp for a DOM event, optionally corrected for handler latency. */
  private stamp(e: Event): number {
    const now = this.clock.now();
    if (!this.latencyCorrection) return now;
    const latency = this.perfNow() - e.timeStamp;
    // event.timeStamp is in the performance.now() domain in modern browsers; anything else
    // (old epoch-based timestamps, synthetic events with 0) yields an implausible value we skip.
    return Number.isFinite(latency) && latency > 0 && latency <= MAX_LATENCY_CORRECTION_MS
      ? now - latency
      : now;
  }

  private holdSource(lane: Lane, src: Source, t: number): void {
    const set = this.holders[lane];
    if (set.has(src)) return;
    set.add(src);
    if (set.size === 1) this.setLane(lane, true, t);
  }

  private releaseSource(src: Source, t: number): void {
    for (let lane = 0; lane < LANES; lane++) {
      const set = this.holders[lane];
      if (set.delete(src) && set.size === 0) this.setLane(lane as Lane, false, t);
    }
  }

  private setLane(lane: Lane, down: boolean, t: number): void {
    this.pressed[lane] = down;
    const ev: InputEvent = { t, lane, down };
    for (const cb of [...this.listeners]) cb(ev);
  }

  private static checkKeys(keys: string[]): string[] {
    if (keys.length !== LANES || new Set(keys).size !== LANES) {
      throw new Error(`KeyboardInput: expected ${LANES} distinct key codes, got [${keys.join(', ')}]`);
    }
    return [...keys];
  }
}
