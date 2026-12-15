# BeatPilot Architecture

BeatPilot has two halves that share **one specification**:

- `game/` — a 4-lane browser rhythm game in TypeScript (Vite, no framework).
- `ai/` — a Python package (`beatpilot`) with a frame-exact simulator, a pixel renderer, and three
  AI components: an OpenCV **vision agent**, a tabular **Q-learning agent**, and a DSP **auto-charter**.

The rules (judgment windows, scoring, hold behaviour) and the playfield geometry (480×720 canvas,
judge line at y = 612, note colors) are defined once in [`docs/SPEC.md`](SPEC.md) and
[`spec/rules.json`](../spec/rules.json). Both languages read the same JSON, and golden replay tests
in `spec/golden/` check that the TypeScript engine and the Python simulator give identical results.

## 1. Module map

```mermaid
flowchart LR
    subgraph SPEC["spec/ (single source of truth)"]
        RJ[rules.json]
        CS[chart.schema.json]
        GOLD["golden/<br/>handcrafted + fuzz cases"]
    end

    subgraph CHARTS["charts/"]
        CJ["*.json + index.json"]
    end

    subgraph GAME["game/ (TypeScript)"]
        direction TB
        CLK[core/clock + loop]
        GCH[core/chart]
        GJ[core/judge + score]
        REN[render/PlayfieldRenderer]
        INP[input/KeyboardInput]
        AUD[audio/SynthSong]
        UI[ui/screens]
        GAI[ai/autoplay + replay]
        EDT["editor<br/>chart editor + test-play"]
        REC["records + i18n + pwa"]
        APP[app.ts / main.ts]
        APP --> CLK & GCH & GJ & REN & INP & AUD & UI & GAI & EDT & REC
        EDT --> GJ & GAI
    end

    subgraph AI["ai/beatpilot (Python)"]
        direction TB
        PR[rules / chart / judge]
        SIM[sim.Simulator]
        PREN[render.render_frame]
        ENV[env.BeatPilotEnv<br/>gymnasium]
        VIS[agents/vision<br/>OpenCV]
        RL[agents/rl + train_rl<br/>numpy Q-learning]
        GEN[songgen / chartgen]
        CHT[charter<br/>spectral flux + tempo]
        SIM --> PR
        ENV --> SIM
        ENV --> PREN
        VIS -. pixels only .-> PREN
        RL --> ENV
    end

    RJ --> GJ & REN & PR & PREN
    CS --> GCH & PR
    GEN --> CJ
    CJ --> GCH & PR
    CHT -->|auto_chart| CJ
    GOLD --> GJ & SIM
    BENCH[scripts/benchmark.py] --> SIM & VIS & RL
    MEDIA[scripts/make_media.py] --> PREN & VIS
```

| Area | Key files | Responsibility |
|---|---|---|
| Spec | `spec/rules.json`, `spec/chart.schema.json`, `docs/SPEC.md` | Rules, chart format, playfield geometry |
| Game core | `game/src/core/*` | Clock (AudioContext-based), chart parsing, judgment, score |
| Game I/O | `game/src/render`, `game/src/input`, `game/src/audio`, `game/src/ui` | Canvas renderer, keyboard/touch input, synthesized music, screens |
| Game AI | `game/src/ai/*` | Autoplay bot, replay player/recorder ("Watch AI" mode) |
| Editor | `game/src/editor/*` | Chart editor: grid snapping, undo/redo commands, validation, live and headless test-play |
| Extras | `game/src/records`, `game/src/i18n`, `game/src/pwa` | Personal records + timing stats, English/Korean UI, service worker registration |
| Python core | `ai/beatpilot/{rules,chart,judge,sim}.py` | Exact mirror of the TS engine, fixed-timestep simulator |
| Rendering | `ai/beatpilot/render.py` | Pixel-exact replica of the web playfield (OpenCV, uint8 BGR) |
| Agents | `ai/beatpilot/agents/{vision,rl}.py`, `ai/beatpilot/train_rl.py` | Vision player, RL player |
| Content | `ai/beatpilot/{songgen,chartgen}.py`, `ai/beatpilot/charter/` | Built-in songs, auto-charting from audio |
| Tooling | `scripts/benchmark.py`, `scripts/make_media.py`, `scripts/golden_gen.py`, `scripts/parity/`, `scripts/perf/`, `.github/workflows` | Benchmarks, media, golden cases, pixel parity, judge performance, CI |

## 2. Game loop (browser)

The audio clock is the master clock: song time is derived from `AudioContext.currentTime`, so visuals,
input timestamps and music cannot drift apart.

```mermaid
sequenceDiagram
    autonumber
    participant RAF as requestAnimationFrame
    participant CLK as GameClock (AudioContext)
    participant KB as KeyboardInput
    participant J as JudgeEngine
    participant S as ScoreKeeper
    participant R as PlayfieldRenderer
    participant A as SynthSong

    A->>CLK: start(songMs = 0) — music scheduled on the same clock
    loop every frame
        RAF->>CLK: now()
        KB-->>J: input(t, lane, down) — timestamped on keydown, not on frame
        J-->>S: JudgmentEvent (PERFECT/GREAT/GOOD/MISS)
        RAF->>J: update(now) — auto-miss, hold tails
        J-->>S: JudgmentEvent
        RAF->>R: draw({now, notes, pressed, effects, score})
    end
    J->>S: finished()
    S-->>RAF: result screen (score, rank, FULL COMBO)
```

Key events are stamped with the clock time when they happen (not when the next frame runs), so the
judgment accuracy does not depend on the display frame rate.

## 3. Simulation (Python)

`Simulator(chart, fps, input_latency_ms)` runs the same judge in fixed frames: frame *k* happens at
`k * 1000 / fps` ms. Each `step(actions)` takes the desired key state per lane; press and release
edges become input events (optionally delayed by a latency and jitter). The simulator is fully
**deterministic** (seeded jitter), so every benchmark number in this repo can be reproduced exactly,
and any run can be exported as a SPEC §7 replay and watched in the browser.

## 4. Vision agent pipeline

The vision agent never sees the chart or the simulator state — it gets a 480×720 BGR image and the
current time, exactly what a human sees. The same code can therefore play the real web game from a
screen capture.

```mermaid
flowchart LR
    F[Frame<br/>720×480 BGR uint8] --> ROI[Lane ROIs<br/>x0 = 80 + 80·i, y < 600]
    ROI --> MASK[Color masks<br/>cyan lanes 0/3, white lanes 1/2<br/>+ hold-body color]
    MASK --> CC[Connected components<br/>→ note boxes, hold bodies]
    CC --> TRK[Tracking<br/>match boxes frame-to-frame,<br/>estimate scroll speed px/ms]
    TRK --> TIM[Timing<br/>t_hit = now + (612 − y_bottom) / speed<br/>− latency compensation]
    TIM --> KEY[Key scheduler<br/>press at t_hit, hold while body<br/>covers judge line, release]
    KEY --> ACT[actions: list of 4 bools]
```

1. **Detection** — per-lane color thresholds isolate note heads (72×18 px) and translucent hold
   bodies (48 px wide, 45 % alpha). Connected components give each note's bottom edge.
2. **Tracking** — notes are matched between frames by lane and position; the displacement over the
   elapsed time gives the scroll speed, so the agent does not need to know the speed setting.
3. **Timing** — the predicted hit time is `now + distance_to_judge_line / speed`. Frames are
   discrete, so the agent schedules a press for the predicted time instead of reacting to "note is
   on the line now"; a known input latency is subtracted.
4. **Keys** — taps are pressed and released after a short time; holds are kept down while the hold
   body still covers the judge line.

## 5. Reinforcement-learning loop

```mermaid
flowchart LR
    subgraph ENV["BeatPilotEnv (gymnasium)"]
        SIM2[Simulator] --> FEAT[features obs<br/>per lane: time-to-hit of next 2 notes,<br/>is_hold, holding]
        SIM2 --> REW[reward<br/>+weight per judgment<br/>−0.05 ghost press, −1 MISS]
    end
    FEAT --> DISC[Discretize per lane<br/>time-to-hit bins × hold flags]
    DISC --> Q[(Shared Q-table<br/>numpy, one policy for all 4 lanes)]
    Q -->|ε-greedy| ACTS[action per lane<br/>key down / up]
    ACTS --> SIM2
    REW --> UPD[Q-learning update<br/>Q ← Q + α·(r + γ·max Q′ − Q)]
    UPD --> Q
```

- **State** is discretized independently for each lane and one Q-table is shared by all lanes, so the
  table stays small and every lane's experience trains the same policy.
- **Training** uses only numpy and procedurally generated charts (the five built-in songs are kept
  as held-out evaluation data). 400 episodes take well under a minute on 2 CPU cores (budget: 3 min)
  and write `ai/models/q_table.npy` plus a learning curve to `ai/results/`.

![RL learning curve](media/rl_learning_curve.png)

## 6. Auto-charter

```mermaid
flowchart LR
    WAV[WAV file] --> STFT[STFT<br/>numpy / scipy]
    STFT --> FLUX[Spectral flux<br/>onset envelope]
    FLUX --> PEAK[Peak picking<br/>adaptive threshold]
    FLUX --> TEMPO[Tempo<br/>autocorrelation]
    TEMPO --> GRID[Beat grid]
    PEAK --> Q2[Quantize onsets<br/>to grid]
    GRID --> Q2
    Q2 --> LANE[Lane assignment<br/>spectral band + anti-jack rules]
    LANE --> DENS[Density by level]
    DENS --> OUT[chart.json<br/>validated against schema]
```

The charter is evaluated by synthesizing audio from a known chart, re-charting it, and measuring
onset F1 within ±50 ms (`ai/results/charter_eval.md`).

## 7. Testing strategy

- **Unit tests** on both sides: `vitest` for `game/src/**/*.test.ts`, `pytest` for `ai/tests/`.
- **Golden cross-language tests**: the same replay files (`spec/golden/handcrafted.json` for edge
  cases, `spec/golden/fuzz.json` for seeded random play) are scored by the TS engine and the Python
  engine; every event and the final score must match exactly. Where the engines disagreed, the rule
  was written into SPEC §3.1 first and both sides were fixed to it.
- **Differential tests**: each judge engine is also compared against a deliberately naive reference
  implementation on hundreds of random seeds.
- **Pixel parity**: `scripts/parity/` renders 225 scenes with the web renderer (node-canvas) and the
  Python renderer and compares them pixel by pixel, including at `devicePixelRatio = 2`
  ([PARITY.md](PARITY.md)). This is what lets the vision agent developed on Python frames play the
  browser game.
- **Benchmarks**: `scripts/benchmark.py` runs every AI player on every built-in chart in the
  deterministic simulator ([RESULTS.md](RESULTS.md)); `scripts/perf/` measures judge-engine cost
  per input and per frame.
- **CI** (GitHub Actions): lint + test + build for the game, ruff + pytest for the AI, and automatic
  deployment of `game/dist` to GitHub Pages.
