# Performance

How fast are the judge engines, the Python simulator/renderer and the vision agent, and does the
per-lane-cursor judge design pay off? Everything here is reproducible with the scripts in
`scripts/perf/`. Each script finishes in under 2 minutes on the 2-core dev box.

| Script | Measures | Runtime |
|---|---|---|
| `judge_bench.ts` (+ `naive_judge.ts`, `workload.ts`) | TS `JudgeEngine` (`game/src/core/judge.ts`) vs naive O(n) baseline | ~25 s |
| `judge_bench.py` (+ `naive_judge.py`, `workload.py`) | Python `JudgeEngine` (`ai/beatpilot/judge.py`) vs naive O(n) baseline | ~40 s |
| `pipeline_bench.py` | Python sim + render FPS, vision agent FPS, per-stage breakdown, scaling | ~60 s (`--all`: ~90 s) |

```bash
cd scripts/perf
npm run bench:ts          # bundles judge_bench.ts with game/node_modules' rolldown, runs node --expose-gc
python3 judge_bench.py    # reads results/ts.json for TS<->Python cross-checks, so run it after bench:ts
python3 pipeline_bench.py # --all for all five built-in charts, --quick for a smoke run
```

Raw numbers are written to `scripts/perf/results/{ts,py,pipeline,pipeline_all}.json`.

**Machine:** Intel Xeon @ 2.30 GHz, 2 vCPU, shared with other
workloads during the runs (load average 3 to 6). Node v22.23.5, CPython 3.13.18, numpy 2.5.3, OpenCV 5.0.0. Wall-clock
numbers are therefore noisy, by up to about 2× between runs. The JSON files also store
process-CPU time. **Ratios and growth rates are the reliable signal; read absolute values as
upper bounds.**

## Headline

| | TS cursor engine | TS naive scan | Python cursor engine | Python naive scan |
|---|---:|---:|---:|---:|
| `input()` @ 100k notes | **0.5 µs** | 1,530 µs | **6.0 µs** | 13,220 µs |
| `update()` @ 100k notes, 60 fps | **0.2 µs** | 1,090 µs | **1.7 µs** | 6,495 µs |
| whole 100k-note song (≈3.5 h), 240 fps loop | **0.65 s** | ≈45 min (projected) | ≈6 s (projected) | ≈5 h (projected) |
| growth 1k → 100k notes | flat | ×40 to ×130 | flat | ×170 |

- Both cursor engines are **O(1) per event, independent of chart length**. The naive engines grow
  linearly. At 100k notes the cursor engine is about **3,000× (TS) and 2,200× (Python) faster per
  input** and **5,000× / 3,800× faster per update**.
- TS cursor `update()` costs at most about 0.2 µs. That is under 0.005 % of a 240 fps frame
  (4.17 ms). The Python naive engine at 100k notes needs 6.5 ms per update, which **cannot even
  sustain 240 fps**.
- **Vision agent loop: about 900 to 1,000 FPS** after fixes P1 and P2 (was 390 to 440 FPS in a
  same-day default run before them; sim + render + agent, 60 fps simulated time). That is 15× to
  17× faster than real time, with 100 % accuracy unchanged. **Sim + render alone: 4,700 to 5,800
  FPS**, and up to 7,900 FPS with an oracle policy.
- `VisionAgent.act()` went from about 2.1 to 2.3 ms to **0.80 to 0.91 ms per frame** (P1: contiguous
  ROI before `cv2.inRange`). `Simulator.visible_notes()` is now O(visible) (P2): **6 to 9 µs at
  any chart length**, down from 7.5 ms at 100k notes. See
  [2026-12-15 fixes](#2026-12-15-fixes-p1-and-p2-before--after).

## 1. Judge engines: cursor vs naive O(n) scan

**Workload** (`workload.ts`, mirrored line by line in `workload.py`): mulberry32-seeded charts
with 1k, 10k and 100k notes, 20 % holds and constant density (about 8 notes/s, 60 ms per-lane
gap). A bigger chart is a *longer* song, not a denser one, so the events per frame stay constant
and any growth in per-call cost is purely algorithmic. The input is a **perfect replay**: press on
`t`, taps released 30 ms later, holds released at `t + dur`.

**Modes:**
- *replay*: every input goes through `input()`, which runs `update(t)` first. Reported as ns per
  `input()` call and ns per *event* (inputs + judgments emitted).
- *fps60 / fps240*: game loop. Each frame delivers the due inputs, then calls `update(now)`.
  `update()` is timed on its own, with timer overhead subtracted.

**Baseline** (`naive_judge.ts` / `naive_judge.py`): the same SPEC §3/§3.1 rules implemented the
textbook way. Every `update()` scans all notes for auto-misses and due hold tails. Every `input()`
scans all notes for the active hold and for the earliest unjudged head in the window, then applies
the same canonical event order (`due, kind, index, part`).

Naive runs have a time budget (1.5 s TS, 1.2 s Python, at least 3.5 s at 1k notes) and are then
stopped. Their per-call cost is taken from the sampled prefix. This is valid because, with
constant density, a naive call costs O(n) wherever in the song it happens. "proj." marks a full run
extrapolated from such a sample.

### TypeScript (node v22, best of 5 for cursor)

| engine | notes | heap B/note | `input()` ns | `update()` ns @60 | `update()` ns @240 | replay ns/event | full run @240 fps |
|---|---:|---:|---:|---:|---:|---:|---:|
| cursor | 1,000 | 94 | 104 | 47 | 23 | 65 | 19 ms |
| naive | 1,000 | 82 | 38,248 | 8,206 | 4,921 | 23,965 | 171 ms |
| cursor | 10,000 | 90 | 99 | 94 | 176 | 62 | 102 ms |
| naive | 10,000 | 81 | 146,473 | 122,089 | 126,316 | 91,637 | ≈44 s (proj.) |
| cursor | 100,000 | 91 | 509 | 214 | 57 | 318 | 653 ms |
| naive | 100,000 | 80 | 1,530,341 | 1,089,741 | 813,564 | 953,205 | ≈45 min (proj.) |

### Python (CPython 3.13, GC disabled while timing)

| engine | notes | heap B/note | `input()` ns | `update()` ns @60 | `update()` ns @240 | replay ns/event | full run @240 fps |
|---|---:|---:|---:|---:|---:|---:|---:|
| cursor | 1,000 | 161 | 2,251 | 792 | 774 | 1,410 | 35 ms |
| naive | 1,000 | 151 | 76,627 | 43,241 | 43,912 | 48,012 | 1.5 s |
| cursor | 10,000 | 164 | 4,465 | 2,407 | 1,860 | 2,792 | 0.85 s |
| naive | 10,000 | 156 | 1,360,447 | 723,348 | 1,041,269 | 847,678 | ≈5.7 min (proj.) |
| cursor | 100,000 | 165 | 5,954 | 1,707 | 1,354 | 3,720 | ≈6 s (proj.) |
| naive | 100,000 | 156 | 13,220,332 | 6,494,642 | 5,957,702 | 8,335,973 | ≈5 h (proj.) |

### Correctness checks (both run on every bench run)

- **Cursor and naive engines agree exactly.** For n ≤ 10k, a full *noisy* replay (every edge
  shifted by a deterministic −150 to +150 ms) gives an identical `ScoreState` in both languages.
  That replay mixes all four judgments, ghost taps, auto-misses, early hold releases and hits after
  a hold's end; at 10k notes the counts are PERFECT 3,846, GREAT 2,417, GOOD 2,609, MISS 3,118,
  maxCombo 30. The 1k perfect replay also matches in the 60 fps, 240 fps and replay modes.
- **TS and Python engines agree exactly.** The chart fingerprints are equal (`0x84804496`,
  `0xdb0f5686`, `0x2ed1dd0c`), so both languages judge the same input. The final perfect-replay
  scores (n = 1k, 10k, 100k) and the noisy-replay scores (1k, 10k) are identical. This adds a
  100k-note scale to the golden tests in `spec/golden/`.

### Analysis

1. **The per-lane cursor design is what makes the engine O(1).** Each lane keeps its notes sorted
   with a pointer to the earliest unjudged head, plus at most one active hold. `update()` checks 4
   active holds and advances 4 cursors past notes whose GOOD window has passed. `input()` looks at
   one cursor. All of these amortise to O(1) per note over a song, so costs are flat from 1k to
   100k notes. The leftover variation (TS 50 to 500 ns, Python 0.8 to 6 µs) is load noise and
   cache effects, not growth: CPU-time per input is 104 / 237 / 191 ns in TS and 2.3 / 3.4 /
   3.4 µs in Python.
2. **The naive scan grows linearly, as expected.** Each ×10 in notes makes it about ×4 to ×15
   (TS) and ×9 to ×18 (Python) slower per call; the jumps are uneven because of noise and the
   1k chart fitting in cache. Even at 1k notes (a long real chart; the built-in charts have 78 to
   676), naive TS `update()` costs 5 to 8 µs per frame. That is still affordable, so for real
   charts the cursor design is about headroom and battery rather than necessity. At 10k+ notes,
   naive becomes the frame budget itself: Python needs 0.7 to 1 ms per update at 10k and 6.5 ms at
   100k.
3. **TS is 20× to 30× faster than Python** on the same algorithm (JIT vs interpreter). Python's
   cursor engine at 1 to 3 µs per call is still negligible next to rendering (about 200 µs) and
   vision (about 2 ms), so the Python judge never limits RL or vision training.
4. **Memory** per note is 80 to 95 B in TS (V8 objects) and 150 to 165 B in Python (dataclass
   `NoteState`; tracemalloc). The cursor engine's extra lane-index arrays cost about 10 B per note.
5. **`update()` @240 is sometimes faster than @60** (TS 1k/100k, Python): at 240 fps most frames
   have nothing due, and the cost is dominated by the fixed check of 4 lanes.

## 2. Python simulator + renderer + vision agent

`pipeline_bench.py` runs the same loop as `beatpilot.agents.vision.run_episode` (observe → act →
step) at 60 fps simulated time, speed 0.6, without latency, and times each stage separately.
`cv2.setNumThreads(1)` is set. Numbers are wall µs per frame.

### Vision agent, full songs (`--all`, `results/pipeline_all.json`, before P1/P2)

This run predates the P1/P2 fixes; see the before/after section below for current numbers.

| chart | lvl | notes | frames | `visible_notes` | `render_frame` | `act` | `step` | loop FPS | sim+render FPS | `act()` FPS | accuracy |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| paper-lantern-drift | 2 | 78 | 4,063 | 7 | 157 | 1,633 | 11 | 552 | 5,725 | 612 | 100.00 % |
| morning-circuit | 4 | 157 | 4,394 | 9 | 148 | 1,594 | 11 | 567 | 5,949 | 627 | 100.00 % |
| glass-horizon | 6 | 241 | 4,695 | 27 | 252 | 2,792 | 22 | 323 | 3,327 | 358 | 100.00 % |
| prism-runner | 8 | 479 | 4,999 | 38 | 312 | 3,212 | 23 | 279 | 2,680 | 311 | 100.00 % |
| kilowatt-comet | 10 | 676 | 5,177 | 34 | 188 | 2,013 | 16 | 444 | 4,198 | 497 | 100.00 % |

A default run (levels 2/6/10, 60 s, `results/pipeline.json`) gave 417 / 448 / 331 loop FPS, again
with 100 % accuracy. The spread between the two runs (glass-horizon 323 vs 448 FPS) is machine
load, not the chart. Worst single frames were 9 to 27 ms, all caused by scheduler preemption.

Oracle policy (perfect presses from the chart, no agent): sim + render reaches **4,900 to 7,400
FPS** (`visible` 5 to 11 µs, `render` 126 to 179 µs, `step` 6 to 16 µs).

### Scaling with chart length (synthetic charts, first 1,000 frames, before P1/P2)

| notes | policy | `visible_notes` µs | `render_frame` µs | act/policy µs | `step` µs | loop FPS | sim+render FPS |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1,000 | oracle | 78 | 300 | 6 | 30 | 2,359 | 2,450 |
| 10,000 | oracle | 971 | 568 | 15 | 27 | 632 | 639 |
| 100,000 | oracle | 6,012 | 450 | 8 | 31 | 154 | 154 |
| 1,000 | vision | 113 | 598 | 4,553 | 39 | 188 | 1,331 |
| 10,000 | vision | 976 | 699 | 4,526 | 52 | 160 | 579 |
| 100,000 | vision | 6,073 | 403 | 2,661 | 27 | 109 | 154 |

Micro-benchmarks (busy frame with 10 visible notes): `render_frame` 200 to 280 µs, of which 45 to
60 µs is the fixed cost (copying the cached 480×720 background); `act()` 1.9 ms.

### Analysis and findings

- **P1 (resolved 2026-12-15): `VisionAgent.act()` spent most of its time in `cv2.inRange` on a
  non-contiguous view.**
  - What happens: `_lane_masks` in `ai/beatpilot/agents/vision.py` subsamples columns with
    `frame[0:roi, x0:x1:COL_STEP]`. OpenCV cannot wrap a column-strided array, so each of the 4
    `inRange` calls copies it internally.
  - Profile (600 frames, cProfile): `inRange` takes 0.91 s of 1.71 s (53 %),
    `connectedComponentsWithStats` 0.25 s, and the per-lane `sorted()` of tracks 0.18 s.
  - Measured on a 600×80 strip: 240 µs per `inRange` on the strided view vs 30 µs on a contiguous
    copy. A NumPy `.copy()` of the strided view costs 186 µs, but
    `cv2.resize(frame[0:roi, x0:x1], (w//4, roi), interpolation=cv2.INTER_NEAREST)` costs 56 µs and
    is **bit-identical** to `[:, ::4]`.
  - Fix applied: `_strip()` in `vision.py` makes the strip contiguous once with that resize
    (NumPy `ascontiguousarray` fallback if the width is not a multiple of `COL_STEP`). Tests assert
    the strip and both masks are bit-identical to the strided version (random, colour-biased and
    rendered frames, tol 0/28/60). The saving was larger than the 0.8 ms estimate: about 1.2 to
    1.4 ms per frame (see below).
- **P2 (resolved 2026-12-15): `Simulator.visible_notes()` was O(n) per frame.** It scanned every
  `NoteState` (`ai/beatpilot/sim.py`): 7 to 38 µs on the built-in charts, 0.97 ms at 10k notes
  and 6 ms at 100k. At 100k it dominated the frame (154 FPS).
  - Fix applied: the simulator keeps each lane's notes in the judge's order (stable sort by `t`)
    with a cursor that skips judged heads once (judged heads are always a prefix, because the
    judge only judges a lane's earliest unjudged head). Each call walks from the cursor while
    `t <= now + window`, adds `engine.active_hold(lane)`, and sorts the few results by index. The
    output is the same list in the same order. A randomized test (12 seeds: unsorted charts,
    jitter, latency, mashing, mid-song reset, windows from −50 ms to 1e9) compares it with the old
    scan on every frame.
- **P3: `render_frame` is cheap and bounded.** It costs about 45 µs fixed plus about 15 µs per
  rectangle, and it only receives visible notes. The note area never has more than about 20
  rectangles, so rendering stays under 0.6 ms even in the worst case measured. As a result,
  **rendering is not a bottleneck for training**: sim + render runs 45× to 100× faster than real
  time on the shipped charts.
- **Real-time headroom.** A real 60 fps game needs 16.7 ms per frame. The full Python pipeline
  used 1.8 to 3.6 ms (5× to 9× headroom) before P1/P2 and now uses about 1.0 to 1.1 ms, about 15×
  to 17× headroom. In the browser, the TS judge's share of a frame is
  effectively zero (under 0.5 µs), so the frame budget belongs entirely to Canvas drawing.

## 2026-12-15 fixes (P1 and P2): before / after

Both runs are the default `python3 scripts/perf/pipeline_bench.py` (levels 2/6/10 played to the
end, plus the scaling runs), done back to back on the same machine. Load average was 4.7 before
and 4.6 after. Values are µs per frame unless noted.

| chart | `visible` before → after | `act` before → after | loop FPS before → after | `act()` FPS before → after | accuracy |
|---|---:|---:|---:|---:|---:|
| paper-lantern-drift (lvl 2) | 8 → 5 | 2,072 → 804 | 438 → **1,004** | 483 → 1,244 | 100 % → 100 % |
| glass-horizon (lvl 6) | 17 → 6 | 2,283 → 884 | 400 → **945** | 438 → 1,131 | 100 % → 100 % |
| kilowatt-comet (lvl 10) | 39 → 7 | 2,317 → 906 | 387 → **897** | 432 → 1,103 | 100 % → 100 % |

| synthetic notes | policy | `visible` before → after | loop FPS before → after |
|---:|---|---:|---:|
| 1,000 | oracle | 73 → 9 | 2,224 → 2,740 |
| 10,000 | oracle | 856 → 6 | 724 → 3,867 |
| 100,000 | oracle | 7,457 → 6 | 124 → **3,572** |
| 1,000 | vision | 94 → 9 | 240 → 674 |
| 10,000 | vision | 827 → 8 | 199 → 708 |
| 100,000 | vision | 8,682 → 8 | 77 → **711** |

- Micro: `act()` on a static busy scene went from 2,882 to 840 µs. In a same-process A/B test
  (busy rendered frame, `cv2.setNumThreads(1)`, 2,000 calls, 3 rounds), `_lane_masks` took about
  1,030 to 1,050 µs with the strided view and 240 to 320 µs with the contiguous strip, about 4×
  faster. This A/B confirms the gain is not load noise.
- `visible_notes` no longer depends on chart length: 6 to 9 µs at 1k, 10k and 100k notes.
  The 100k-note oracle loop is about 29× faster.
- Vision accuracy is unchanged. The bench charts (levels 2, 6, 10) all score 100 %. The vision CLI
  (`python -m beatpilot.agents.vision --chart …`) also gives 100.00 % on prism-runner (492/492
  PERFECT) and morning-circuit (174/174 PERFECT).

## Methodology notes

- Timers: `process.hrtime.bigint()` (TS) and `time.perf_counter_ns()` (Python). The empty-interval
  overhead (44 to 65 ns) is subtracted from per-`update()` timings. CPU time comes from
  `process.cpuUsage()` and `time.process_time_ns()`.
- TS is bundled with rolldown from `game/node_modules`, so no extra dependencies are needed. Runs
  are JIT-warmed on a 2k-note chart first. Heap is measured with `--expose-gc`; Python memory with
  `tracemalloc`. Python GC is disabled inside timed loops.
- The perfect replay makes the judges' hot paths realistic: every input hits, and holds are active
  about 20 % of the time. The noisy replay exists only for correctness, not timing.
- `scripts/benchmark.py` (outside this task's scope) measures AI *play quality*. This document
  covers *speed* only.
