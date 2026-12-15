// Tiny DOM helpers shared by the UI screens.
// All text goes through `textContent` / attributes — never innerHTML — so chart
// metadata (titles, artists, ...) can never inject markup.
import './ui.css';

type Attrs = Record<string, string | number | boolean | undefined>;

/**
 * Create an element. `attrs` are set with setAttribute (booleans toggle presence,
 * undefined is skipped); string children become text nodes.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

/** Collects teardown callbacks so every mount* can return a single unmount(). */
export class Disposer {
  private fns: Array<() => void> = [];
  private done = false;

  add(fn: () => void): void {
    this.fns.push(fn);
  }

  /** addEventListener that is automatically removed on dispose. */
  listen<E extends Event>(
    target: EventTarget,
    type: string,
    fn: (e: E) => void,
    opts?: AddEventListenerOptions,
  ): void {
    const l = fn as EventListener;
    target.addEventListener(type, l, opts);
    this.add(() => target.removeEventListener(type, l, opts));
  }

  dispose(): void {
    if (this.done) return;
    this.done = true;
    for (const fn of this.fns.splice(0).reverse()) fn();
  }
}

/** Mount `node` into `root` (replacing previous content) and return an idempotent unmount. */
export function mountInto(root: HTMLElement, node: HTMLElement, d: Disposer): () => void {
  root.replaceChildren(node);
  d.add(() => node.remove());
  return () => d.dispose();
}

/** Human-readable label for a KeyboardEvent.code ("KeyD" → "D", "Space" → "Space"). */
export function keyLabel(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return 'Num ' + code.slice(6);
  const map: Record<string, string> = {
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
    BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=',
    Backquote: '`', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  };
  return map[code] ?? code;
}
