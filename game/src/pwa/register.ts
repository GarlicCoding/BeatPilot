/**
 * Service worker registration for the installable PWA (see docs/PWA.md).
 * Registers `sw.js` (served from game/public) only in production builds and only when the
 * browser supports service workers and the page is in a secure context. Never throws.
 */
export interface RegisterOptions {
  /** Override production detection (defaults to `import.meta.env.PROD`). */
  isProd?: boolean;
  /** Override the navigator (tests). */
  nav?: Pick<Navigator, 'serviceWorker'> | undefined;
  /** Override the secure-context check (defaults to `window.isSecureContext`). */
  secure?: boolean;
  /** SW script URL, resolved against `document.baseURI` (default `sw.js`, works with Vite base './'). */
  scriptUrl?: string;
  /** Called when a new worker has taken control (e.g. show "updated, reload" toast). */
  onUpdate?: (reg: ServiceWorkerRegistration) => void;
}

function detectProd(): boolean {
  try {
    return Boolean(import.meta.env?.PROD);
  } catch {
    return false;
  }
}

export async function registerServiceWorker(
  opts: RegisterOptions = {},
): Promise<ServiceWorkerRegistration | null> {
  const isProd = opts.isProd ?? detectProd();
  if (!isProd) return null;
  const nav = 'nav' in opts ? opts.nav : typeof navigator !== 'undefined' ? navigator : undefined;
  if (!nav || !('serviceWorker' in nav) || !nav.serviceWorker) return null;
  const secure = opts.secure ?? (typeof window !== 'undefined' ? window.isSecureContext !== false : false);
  if (!secure) return null;
  try {
    const base = typeof document !== 'undefined' ? document.baseURI : undefined;
    const url = base ? new URL(opts.scriptUrl ?? 'sw.js', base).href : (opts.scriptUrl ?? 'sw.js');
    const reg = await nav.serviceWorker.register(url, { scope: './' });
    if (opts.onUpdate) {
      const cb = opts.onUpdate;
      reg.addEventListener?.('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'activated' && nav.serviceWorker.controller) cb(reg);
        });
      });
    }
    return reg;
  } catch (err) {
    console.warn('[pwa] service worker registration failed', err);
    return null;
  }
}
