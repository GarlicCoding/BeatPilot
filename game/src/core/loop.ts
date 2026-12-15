/**
 * Frame loop driven by requestAnimationFrame (with a setTimeout fallback for non-browser hosts).
 *
 * `fn` receives the time since the previous frame in ms. The first frame gets 0, and large gaps
 * (tab in background, debugger pause) are clamped to `maxDtMs` so per-frame logic never sees an
 * enormous step. Game time itself should come from the clock, not by summing dt.
 */

export interface LoopOptions {
  /** Upper bound for dt passed to fn (ms). Default 100. */
  maxDtMs?: number;
  /** Override scheduler (tests). Defaults to window.requestAnimationFrame or a ~60 Hz timeout. */
  requestFrame?: (cb: (timestampMs: number) => void) => number;
  /** Matching cancel function for `requestFrame`. */
  cancelFrame?: (handle: number) => void;
}

const DEFAULT_MAX_DT_MS = 100;
const FALLBACK_FRAME_MS = 1000 / 60;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function defaultScheduler(): Pick<Required<LoopOptions>, 'requestFrame' | 'cancelFrame'> {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    return {
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (h) => cancelAnimationFrame(h),
    };
  }
  return {
    requestFrame: (cb) => setTimeout(() => cb(nowMs()), FALLBACK_FRAME_MS) as unknown as number,
    cancelFrame: (h) => clearTimeout(h as unknown as ReturnType<typeof setTimeout>),
  };
}

/**
 * Call `fn(dtMs)` once per animation frame until the returned stop function is called.
 * Stop is idempotent and safe to call from inside `fn`.
 */
export function startLoop(fn: (dtMs: number) => void, options: LoopOptions = {}): () => void {
  const fallback = defaultScheduler();
  const requestFrame = options.requestFrame ?? fallback.requestFrame;
  const cancelFrame = options.cancelFrame ?? fallback.cancelFrame;
  const maxDt = options.maxDtMs ?? DEFAULT_MAX_DT_MS;

  let stopped = false;
  let handle: number | null = null;
  let last: number | null = null;

  const frame = (ts: number): void => {
    handle = null;
    if (stopped) return;
    let dt = last === null ? 0 : ts - last;
    last = ts;
    if (dt < 0) dt = 0;
    else if (dt > maxDt) dt = maxDt;
    // Schedule the next frame first so the loop survives an exception thrown by fn;
    // calling stop() inside fn cancels this pending request.
    handle = requestFrame(frame);
    fn(dt);
  };

  handle = requestFrame(frame);

  return () => {
    if (stopped) return;
    stopped = true;
    if (handle !== null) cancelFrame(handle);
    handle = null;
  };
}
