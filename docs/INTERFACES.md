# Module boundaries & interfaces

Each module is confined to the files listed for it and talks to other modules only through the
interfaces below. Shared, read-only contracts: `docs/SPEC.md`, `spec/rules.json`,
`game/src/core/types.ts`.

## Web game (`game/`, TypeScript, Vite, Vitest). Tests: `game/src/**/*.test.ts`

| # | Module | Files | Exports |
|---|---|---|---|
| G1 | clock & loop | `src/core/clock.ts`, `src/core/loop.ts` | `class GameClock { constructor(ctx: AudioContext \| null); start(atSongMs?: number): void; pause(): void; resume(): void; now(): number /*song ms*/; setOffset(ms:number): void; running: boolean }` (uses AudioContext.currentTime when available, performance.now fallback, supports a `ManualClock` for tests/recording: `class ManualClock { now(); set(ms) }`). `function startLoop(fn:(dtMs:number)=>void): () => void` (rAF, returns stop). |
| G2 | chart | `src/core/chart.ts` | `parseChart(json: unknown): Chart` (validates per SPEC §2, throws `ChartError` with message), `chartTotalJudgments(c): number`, `chartDurationMs(c): number`, `loadChart(url): Promise<Chart>`, `listBuiltinCharts(): Promise<{id,title,level,bpm,url}[]>` (reads `/charts/index.json`). |
| G3 | judge & score | `src/core/judge.ts`, `src/core/score.ts` | `class JudgeEngine implements IJudgeEngine { constructor(chart: Chart, rules?: Rules) }`, `judgeDelta(absMs): Judgment\|null`, `class ScoreKeeper { apply(ev: JudgmentEvent): void; state: ScoreState; rank(): string; fullCombo(): boolean }`, `rules` constant mirroring spec/rules.json (import json). |
| G4 | renderer | `src/render/*.ts` | `class PlayfieldRenderer { constructor(canvas: HTMLCanvasElement); draw(frame: RenderFrame): void }` where `RenderFrame = { now:number; speed:number; notes: NoteState[]; pressed: boolean[]; effects: JudgmentEvent[]; score: ScoreState; title:string }`. Must follow SPEC §5 exactly (logical 480×720, scale with devicePixelRatio). Also `drawHud`, judgment popups, hit flash in effects area. |
| G5 | input & settings | `src/input/*.ts`, `src/settings.ts` | `class KeyboardInput { constructor(target: Window, clock: {now():number}, keys?: string[]); onEvent(cb:(e:InputEvent)=>void): ()=>void; pressed: boolean[]; dispose() }` (ignores key repeat, also touch zones for mobile). `Settings { speed:number; offsetMs:number; keys:string[]; volume:number }`, `loadSettings()`, `saveSettings(s)` (localStorage in try/catch). |
| G6 | audio synth | `src/audio/*.ts` | `class SynthSong { constructor(ctx: AudioContext, chart: Chart); start(whenCtxTime: number, fromSongMs?: number): void; stop(): void }` per SPEC §6. `playHitSound(ctx, lane)`. |
| G7 | UI screens | `src/ui/*.ts`, `src/ui/*.css` | `mountSongSelect(root, charts, onPick(id))`, `mountResult(root, result:{score:ScoreState; rank:string; fullCombo:boolean; chart:ChartMeta; player:string}, onRetry, onBack)`, `mountSettings(root, settings, onSave)`. DOM-based, no framework. |
| G8 | in-browser AI | `src/ai/*.ts` | `function autoplayReplay(chart: Chart, opts?: {humanize?: number; seed?: number}): Replay` (perfect/humanized bot), `class ReplayPlayer { constructor(replay: Replay); poll(now:number): InputEvent[] }`, `class ReplayRecorder { record(e: InputEvent); toReplay(chartId, player): Replay }`. |
| I1 | integration | `index.html`, `src/main.ts`, `src/app.ts`, `public/charts` copy step | wires everything; modes: Play, Watch AI (autoplay / loaded replay file). |

## AI (`ai/`, Python 3.11+, package `beatpilot`, numpy + opencv + gymnasium). Tests: `ai/tests/test_*.py`

| # | Module | Files | Exports |
|---|---|---|---|
| P1 | rules/chart/judge | `beatpilot/rules.py`, `beatpilot/chart.py`, `beatpilot/judge.py` | `RULES` (loaded from spec/rules.json), `@dataclass Note(t:int, lane:int, type:str, dur:int=0)`, `@dataclass Chart(meta:dict, notes:list[Note])`, `load_chart(path)->Chart`, `validate_chart(dict)` raises `ChartError`, `save_chart(chart,path)`, `class JudgeEngine(chart)` with `.input(t, lane, down)->list[JudgmentEvent]`, `.update(now)->list[JudgmentEvent]`, `.score -> ScoreState(score, accuracy, combo, max_combo, counts, judged, total)`, `.finished()`, `rank(acc)`. Exact mirror of TS. |
| P2 | simulator | `beatpilot/sim.py` | `class Simulator(chart, speed=0.6, fps=60, input_latency_ms=0)`: `.reset()`, `.step(actions: list[bool]) -> StepResult(now, events, done)` where actions = desired key-down state per lane for this frame (press/release edges become input events at frame time), `.visible_notes() -> list[NoteState]`, `run_replay(chart, replay_dict) -> ScoreState`. |
| P3 | env | `beatpilot/env.py` | `class BeatPilotEnv(gymnasium.Env)` `obs_mode="features"\|"pixels"`; features obs: per lane next 2 notes' time-to-hit (ms, clipped ±1000, normalized) + is_hold + holding flag; action = `MultiBinary(4)`; reward = judgment weight per event, -0.05 per ghost press, -1 on MISS. `register()` for `"BeatPilot-v0"`. |
| P4 | renderer | `beatpilot/render.py` | `render_frame(notes_states, now, speed=0.6, pressed=None) -> np.ndarray (720,480,3) uint8 BGR` pixel-exact SPEC §5 (OpenCV, background layer cached). |
| P5 | vision agent | `beatpilot/agents/vision.py` | `class VisionAgent(latency_ms=0)`: `.act(frame_bgr, now_ms) -> list[bool]`. Detects notes ONLY from pixels (color masks per lane ROI, connected components), estimates scroll speed by tracking between frames, predicts hit time, handles holds (keep down while hold body overlaps judge line). Must NOT read chart/sim internals. Also `cli: python -m beatpilot.agents.vision --chart charts/x.json` prints score. |
| P6 | RL agent | `beatpilot/agents/rl.py`, `beatpilot/train_rl.py` | Tabular Q-learning (numpy only, no torch) on discretized features obs per lane (independent lane policy, shared table), `train(charts, episodes)`, saves `ai/models/q_table.npy`, learning curve CSV + PNG to `ai/results/`. `class RLAgent.act(obs)`. Must train in < 3 min on 2 CPU cores. |
| P7 | song & chart gen | `beatpilot/songgen.py`, `beatpilot/chartgen.py`, `charts/*.json`, `charts/index.json` | `synth_wav(chart, path, sr=44100)` (same musical idea as SPEC §6), `generate_chart(bpm, length_ms, level, seed, style)->Chart` (pattern-based: streams, jacks avoided at low level, holds, chords at high level). Produce 5 built-in charts levels 2,4,6,8,10 with distinct titles (original names) + `charts/index.json` = `[{id,title,level,bpm,url:"charts/<id>.json"}]`. |
| P8 | auto-charter | `beatpilot/charter/*.py` | `python -m beatpilot.charter input.wav -o out.json --level 6`: onset detection (spectral flux, numpy/scipy only), tempo via autocorrelation, beat-grid quantization, lane assignment by spectral band + anti-jack rules, density by level. `auto_chart(wav_path, level) -> Chart`. Evaluate: synth a wav from a known chart (P7), re-chart it, report onset F1 within ±50ms in `ai/results/charter_eval.md`. |

## Shared/infra
| # | Module | Files |
|---|---|---|
| X1 | CI & tooling | `.github/workflows/*.yml` (node test+build, python pytest, GitHub Pages deploy of `game/dist`), `game/eslint.config.js`, `.prettierrc`, `ai/pyproject.toml` ruff section, `.gitignore`, `LICENSE` (MIT), `.editorconfig` |
| X2 | golden cross-tests | `spec/golden/*`, `scripts/golden.*` — same replay through TS & Python must match |
| X3 | benchmarks | `scripts/benchmark.py`, `docs/RESULTS.md`, `docs/media/*` (GIF of AI playing) |
| X4 | docs | `README.md`, `README.ko.md`, `docs/ARCHITECTURE.md` |
