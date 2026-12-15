/**
 * TS judge benchmark: per-lane-cursor JudgeEngine (game/src/core/judge.ts) vs the naive O(n)-scan
 * baseline (scripts/perf/naive_judge.ts) on synthetic 1k / 10k / 100k-note charts.
 *
 * Build + run (from scripts/perf):  npm run bench:ts      (needs game/node_modules installed)
 * Options: --quick (1k/10k only), --budget <ms> (time budget per naive run, default 1500)
 * Writes scripts/perf/results/ts.json and prints markdown tables.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { JudgeEngine } from '../../game/src/core/judge';
import type { Chart, InputEvent, JudgmentEvent, ScoreState } from '../../game/src/core/types';
import { NaiveJudge } from './naive_judge';
import { chartEnd, fingerprint, makeChart, noisyReplay, perfectReplay } from './workload';

interface Engine {
  input(ev: InputEvent): JudgmentEvent[];
  update(now: number): JudgmentEvent[];
  readonly score: ScoreState;
}
type Factory = (c: Chart) => Engine;

const args = process.argv.slice(2);
const QUICK = args.includes('--quick');
const BUDGET_MS = Number(args[args.indexOf('--budget') + 1]) || 1500;
const SIZES = QUICK ? [1_000, 10_000] : [1_000, 10_000, 100_000];
const FPS = [60, 240];
const REPS = 5;
const gc: () => void = (globalThis as { gc?: () => void }).gc ?? (() => {});
const now = () => Number(process.hrtime.bigint()); // ns (wall)
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) * 1000; }; // ns (process CPU)

const engines: Record<string, Factory> = {
  cursor: (c) => new JudgeEngine(c),
  naive: (c) => new NaiveJudge(c),
};

/** Timer overhead of one now() pair, subtracted from instrumented per-call timings. */
function timerOverhead(): number {
  // Mean of an empty "a = now(); b = now(); b - a" interval (min over 5 rounds).
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    let acc = 0;
    for (let i = 0; i < 100_000; i++) {
      const a = now();
      acc += now() - a;
    }
    best = Math.min(best, acc / 100_000);
  }
  return best;
}

function memory(f: Factory, chart: Chart): number {
  gc();
  gc();
  const h0 = process.memoryUsage().heapUsed;
  const eng = f(chart);
  gc();
  gc();
  const h1 = process.memoryUsage().heapUsed;
  (globalThis as { __keep?: unknown }).__keep = eng;
  (globalThis as { __keep?: unknown }).__keep = undefined;
  return h1 - h0;
}

interface ReplayResult { nsPerInput: number; cpuNsPerInput: number; nsPerEvent: number; judgments: number; complete: boolean; done: number; score: ScoreState | null }

/** Replay mode: feed every input event (each input() runs update(t) first), then a final update. */
function replay(f: Factory, chart: Chart, evs: InputEvent[], budgetNs: number): ReplayResult {
  const eng = f(chart);
  const c0 = cpu();
  const t0 = now();
  let i = 0;
  let judgments = 0;
  for (; i < evs.length; i++) {
    judgments += eng.input(evs[i]).length;
    if ((i & 63) === 63 && now() - t0 > budgetNs) { i++; break; }
  }
  const complete = i === evs.length;
  if (complete) judgments += eng.update(chartEnd(chart) + 1000).length;
  const dt = now() - t0;
  const dc = cpu() - c0;
  return { nsPerInput: dt / i, cpuNsPerInput: dc / i, nsPerEvent: dt / (i + judgments), judgments, complete, done: i, score: complete ? eng.score : null };
}

interface FrameResult {
  frames: number; totalFrames: number; complete: boolean;
  nsPerFrame: number; cpuNsPerFrame: number; nsPerUpdate: number; projectedRunMs: number; score: ScoreState | null;
}

/** Game-loop mode: at each frame deliver due inputs, then update(now). */
function frameLoop(f: Factory, chart: Chart, evs: InputEvent[], fps: number, budgetNs: number, ovh: number): FrameResult {
  const eng = f(chart);
  const end = chartEnd(chart) + 500;
  const totalFrames = Math.ceil((end * fps) / 1000) + 1;
  let next = 0;
  let updNs = 0;
  const c0 = cpu();
  const t0 = now();
  let k = 0;
  for (; k < totalFrames; k++) {
    const tNow = (k * 1000) / fps;
    while (next < evs.length && evs[next].t <= tNow) eng.input(evs[next++]);
    const u0 = now();
    eng.update(tNow);
    const u1 = now();
    updNs += u1 - u0 - ovh;
    if ((k & 255) === 255 && u1 - t0 > budgetNs) { k++; break; }
  }
  const dt = now() - t0;
  const dc = cpu() - c0;
  const complete = k === totalFrames;
  return {
    frames: k, totalFrames, complete,
    nsPerFrame: dt / k, cpuNsPerFrame: dc / k, nsPerUpdate: updNs / k,
    projectedRunMs: (dt / k) * totalFrames / 1e6,
    score: complete ? eng.score : null,
  };
}

function sameScore(a: ScoreState | null, b: ScoreState | null): string {
  if (!a || !b) return 'n/a (naive sampled)';
  const ok = a.score === b.score && a.maxCombo === b.maxCombo && JSON.stringify(a.counts) === JSON.stringify(b.counts);
  return ok ? 'identical' : `MISMATCH ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
}

/** Full noisy replay through both engines; compares the complete ScoreState (correctness, not speed). */
function noisyCheck(chart: Chart): { cursor: ScoreState; naive: ScoreState; verdict: string } {
  const evs = noisyReplay(chart);
  const run = (f: Factory): ScoreState => {
    const e = f(chart);
    for (const ev of evs) e.input(ev);
    e.update(chartEnd(chart) + 1000);
    return { ...e.score, counts: { ...e.score.counts } };
  };
  const a = run(engines.cursor), b = run(engines.naive);
  const ok = JSON.stringify(a) === JSON.stringify(b);
  return { cursor: a, naive: b, verdict: ok ? 'identical' : 'MISMATCH' };
}

function main(): void {
  const ovh = timerOverhead();
  const out: Record<string, unknown>[] = [];
  // Warm-up (JIT) on a small chart.
  { const c = makeChart(2000, 7); const e = perfectReplay(c); for (const k of Object.keys(engines)) { replay(engines[k], c, e, 1e12); frameLoop(engines[k], c, e, 240, 1e12, ovh); } }

  for (const n of SIZES) {
    const chart = makeChart(n);
    const evs = perfectReplay(chart);
    const fp = fingerprint(chart);
    const noisy = n <= 10_000 ? noisyCheck(chart) : null;
    if (noisy) console.error(`ts noisy-replay check n=${n}: ${noisy.verdict} (counts ${JSON.stringify(noisy.cursor.counts)}, maxCombo ${noisy.cursor.maxCombo})`);
    for (const name of Object.keys(engines)) {
      const f = engines[name];
      const budget = name === 'naive' ? BUDGET_MS * 1e6 : 1e12;
      const reps = name === 'naive' ? 1 : REPS;
      const mem = memory(f, chart);
      let rp: ReplayResult | null = null;
      for (let r = 0; r < reps; r++) { const x = replay(f, chart, evs, budget); if (!rp || x.nsPerInput < rp.nsPerInput) rp = x; }
      const row: Record<string, unknown> = { lang: 'ts', engine: name, notes: n, fingerprint: fp, noisy: name === 'naive' ? noisy : undefined, inputs: evs.length, heapBytes: mem, bytesPerNote: mem / n, replay: rp };
      for (const fps of FPS) {
        let best: FrameResult | null = null;
        for (let r = 0; r < reps; r++) { const x = frameLoop(f, chart, evs, fps, budget, ovh); if (!best || x.nsPerFrame < best.nsPerFrame) best = x; }
        row[`fps${fps}`] = best;
      }
      out.push(row);
      const s = (row.fps240 as FrameResult);
      console.error(`ts ${name} n=${n}: input ${rp!.nsPerInput.toFixed(0)} ns, update@240 ${s.nsPerUpdate.toFixed(0)} ns, frames ${s.frames}/${s.totalFrames}`);
    }
    const c = out[out.length - 2], nv = out[out.length - 1];
    for (const fps of FPS) {
      (nv as Record<string, unknown>)[`check${fps}`] = sameScore((c[`fps${fps}`] as FrameResult).score, (nv[`fps${fps}`] as FrameResult).score);
    }
    (nv as Record<string, unknown>).checkReplay = sameScore((c.replay as ReplayResult).score, (nv.replay as ReplayResult).score);
  }

  const meta = {
    node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, timerOverheadNs: ovh,
    budgetMs: BUDGET_MS, loadavg: os.loadavg(), date: new Date().toISOString(),
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const resDir = join(here, '..', 'results');
  mkdirSync(resDir, { recursive: true });
  writeFileSync(join(resDir, 'ts.json'), JSON.stringify({ meta, rows: out }, (_k, v) => (v && v.counts ? { score: v.score, accuracy: v.accuracy, maxCombo: v.maxCombo, counts: v.counts } : v), 2));

  // Markdown summary
  console.log(`\nTS judge bench — node ${meta.node}, ${meta.cpus} CPU (${meta.cpuModel}), timer overhead ${ovh.toFixed(0)} ns, loadavg ${os.loadavg().map((x) => x.toFixed(1)).join(' ')}\n`);
  console.log('| engine | notes | heap B/note | input() ns | update() ns @60 | update() ns @240 | frame ns @240 | frame CPU ns @240 | replay ns/event | full run @240 (ms) | score check |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const r of out) {
    const a = r.fps60 as FrameResult, b = r.fps240 as FrameResult, rp = r.replay as ReplayResult;
    const proj = b.complete ? b.projectedRunMs.toFixed(1) : `~${b.projectedRunMs.toFixed(0)} (proj., ${((100 * b.frames) / b.totalFrames).toFixed(1)}% run)`;
    console.log(`| ${r.engine} | ${r.notes} | ${(r.bytesPerNote as number).toFixed(0)} | ${rp.nsPerInput.toFixed(0)} | ${a.nsPerUpdate.toFixed(0)} | ${b.nsPerUpdate.toFixed(0)} | ${b.nsPerFrame.toFixed(0)} | ${b.cpuNsPerFrame.toFixed(0)} | ${rp.nsPerEvent.toFixed(0)} | ${proj} | ${r.check240 ?? '-'} |`);
  }
}

main();
