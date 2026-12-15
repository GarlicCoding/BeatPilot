# PWA & share assets (E5)

Self-contained assets in `game/public/` (copied as-is into `dist/` by Vite). All paths are
**relative**, so they work with `base: './'` on a GitHub Pages sub-path.

| File | Purpose |
|---|---|
| `game/public/manifest.webmanifest` | Web app manifest (standalone, `#0b0f1a` theme/background, start_url/scope `./`) |
| `game/public/icons/icon-192.png`, `icon-512.png` | Rounded app icons (`purpose: any`) |
| `game/public/icons/icon-maskable-192.png`, `icon-maskable-512.png` | Full-bleed maskable icons (motif inside the 80% safe zone) |
| `game/public/icons/apple-touch-icon.png` | 180x180 opaque iOS home-screen icon |
| `game/public/icons/favicon.svg`, `favicon-32.png` | Browser tab icons |
| `game/public/og-image.png` | 1200x630 social preview ("BeatPilot" / "A rhythm game that AI learns to play") |
| `game/public/sw.js` | Service worker (see below) |
| `game/src/pwa/register.ts` | `registerServiceWorker(opts?)`: production + supported + secure context only, never throws |
| `scripts/gen_pwa_assets.py` | Regenerates all icons + og-image (Pillow only): `python scripts/gen_pwa_assets.py` |

Artwork is original: four lanes, cyan/off-white notes, one hold, red judge line (SPEC section 5 palette).

## 1. `<head>` snippet for `game/index.html`

Replace the existing `<meta name="theme-color">` and the inline data-URI `<link rel="icon">` with:

```html
    <meta name="theme-color" content="#0b0f1a" />
    <meta name="color-scheme" content="dark" />
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="icon" href="./icons/favicon.svg" type="image/svg+xml" />
    <link rel="icon" href="./icons/favicon-32.png" type="image/png" sizes="32x32" />
    <link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="BeatPilot" />

    <!-- Open Graph / Twitter: replace https://garliccoding.github.io/BeatPilot/ with the deployed Pages URL
         (crawlers need an absolute og:image URL). -->
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="BeatPilot" />
    <meta property="og:title" content="BeatPilot: a rhythm game that AI learns to play" />
    <meta property="og:description" content="A 4-lane browser rhythm game, plus AI players (vision, reinforcement learning, autoplay) that learn to play it." />
    <meta property="og:url" content="https://garliccoding.github.io/BeatPilot/" />
    <meta property="og:image" content="https://garliccoding.github.io/BeatPilot/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="BeatPilot logo art: four lanes with falling notes above a red judge line" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="BeatPilot: a rhythm game that AI learns to play" />
    <meta name="twitter:description" content="A 4-lane browser rhythm game, plus AI players (vision, reinforcement learning, autoplay) that learn to play it." />
    <meta name="twitter:image" content="https://garliccoding.github.io/BeatPilot/og-image.png" />
```

## 2. Registration (in `src/main.ts`)

```ts
import { registerServiceWorker } from './pwa/register';
// after the app has mounted:
void registerServiceWorker();
```

`registerServiceWorker` returns `null` (and does nothing) in `vite dev`, in tests, without
`navigator.serviceWorker`, or on a non-secure origin. It resolves `sw.js` against
`document.baseURI` with scope `./`. Optional `onUpdate(reg)` fires when a new worker takes over.

## 3. Service worker behaviour (`sw.js`)

- Versioned cache `beatpilot-<CACHE_VERSION>`; **bump `CACHE_VERSION` in `sw.js`** for a release that
  must drop old caches. `activate` deletes other `beatpilot-*` caches, then `clients.claim()`;
  `install` calls `skipWaiting()`.
- Install pre-caches the shell (`./`, `index.html`, manifest, icons, `charts/index.json`) and every
  chart URL listed in `charts/index.json`. Missing files do not abort install.
- Fetch (same-origin GET within scope only): cache-first, network fallback, successful responses
  are stored (so Vite's hashed `assets/*` are cached on first load). Navigations are served from the
  cached `index.html` and refreshed in the background, so a deploy is picked up on the next launch;
  offline navigations fall back to the cached shell. Cross-origin and non-GET requests are untouched.
- Works offline after one online visit (game audio is synthesized, so no audio files are needed).

## 4. Validation done

- Manifest parses as JSON; every icon exists and its pixel size matches `sizes` (192, 512, maskable
  192/512, apple 180, favicon 32, og 1200x630); maskable icons are opaque.
- `node --check public/sw.js`; `vitest run src/pwa` (6 tests); `tsc --noEmit` clean for `src/pwa`.
