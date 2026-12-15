// Copies the repository's built-in charts (../charts/*.json, incl. index.json) into
// game/public/charts so Vite serves them in dev and bundles them into dist/ on build.
// Runs automatically via the "predev" / "prebuild" npm scripts.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', '..', 'charts');
const dest = resolve(here, '..', 'public', 'charts');

if (!existsSync(src)) {
  console.warn(`[copy-charts] ${src} not found; skipping`);
  process.exit(0);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

let n = 0;
for (const name of readdirSync(src)) {
  if (!name.endsWith('.json')) continue;
  copyFileSync(join(src, name), join(dest, name));
  n++;
}
console.log(`[copy-charts] copied ${n} file(s) to ${dest}`);
