// Render every scene of scenes.json with the web PlayfieldRenderer (game/src/render), headlessly.
//
// game/src/render/index.ts is bundled with esbuild into .build/render.mjs (game/ is not modified),
// then drawn onto node-canvas (Cairo) canvases. For each scene three PNGs are written to <out>/web/:
//   <name>__spec.png  hud:false, effects:false, DPR 1   (pure SPEC §5.1 playfield, full frame)
//   <name>__full.png  hud + effects + key labels, DPR 1  (what a player sees; note area compared)
//   <name>__dpr2.png  hud/effects off, DPR 2            (hand-made scenes only)
//
// Usage: node scripts/parity/render_web.mjs [--out DIR] [--scenes FILE]   (default DIR = ./out)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const outDir = resolve(arg('--out', join(HERE, 'out')));
const scenesPath = resolve(arg('--scenes', join(HERE, 'scenes.json')));

const { build } = await import('esbuild');
const { createCanvas } = await import('canvas');

const bundle = join(HERE, '.build', 'render.mjs');
await build({
  entryPoints: [join(ROOT, 'game', 'src', 'render', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  outfile: bundle,
  logLevel: 'error',
});
const R = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);

const LANE_TYPES = new Set([0, 1, 2, 3]);
function toNoteStates(scene) {
  return scene.notes.map((n, index) => {
    if (!LANE_TYPES.has(n.lane)) throw new Error(`${scene.name}: bad lane ${n.lane}`);
    const note = { t: n.t, lane: n.lane, type: n.type };
    if (n.type === 'hold') note.dur = n.dur;
    return { note, index, head: n.head, tail: n.tail, holding: n.holding, headDelta: null };
  });
}

function dummyScore(total) {
  return {
    score: 123456, accuracy: 97.25, combo: 42, maxCombo: 77,
    counts: { PERFECT: 30, GREAT: 8, GOOD: 3, MISS: 1 }, judged: 42, total,
  };
}

function render(scene, opts) {
  const canvas = createCanvas(R.WIDTH, R.HEIGHT);
  const renderer = new R.PlayfieldRenderer(canvas, opts);
  const notes = toNoteStates(scene);
  renderer.draw({
    now: scene.now, speed: scene.speed, notes, pressed: scene.pressed,
    effects: scene.effects ?? [], score: dummyScore(notes.length), title: scene.name,
  });
  return canvas.toBuffer('image/png', { compressionLevel: 1 });
}

const { scenes } = JSON.parse(readFileSync(scenesPath, 'utf8'));
const webDir = join(outDir, 'web');
mkdirSync(webDir, { recursive: true });
const t0 = performance.now();
let files = 0;
for (const sc of scenes) {
  writeFileSync(join(webDir, `${sc.name}__spec.png`), render(sc, { dpr: 1, hud: false, effects: false }));
  writeFileSync(join(webDir, `${sc.name}__full.png`),
    render(sc, { dpr: 1, hud: true, effects: true, keyLabels: ['D', 'F', 'J', 'K'] }));
  files += 2;
  if (!sc.name.startsWith('fuzz_')) {
    writeFileSync(join(webDir, `${sc.name}__dpr2.png`), render(sc, { dpr: 2, hud: false, effects: false }));
    files += 1;
  }
}
console.log(`rendered ${scenes.length} scenes (${files} PNGs) to ${webDir} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
