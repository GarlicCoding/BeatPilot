# Vision agent evaluation (P5)

Pixel-only OpenCV player (`beatpilot/agents/vision.py`): the agent receives only the rendered
720x480 BGR frame (SPEC §5) and the song time in ms. It never reads the chart or simulator; scroll
speed is estimated by tracking note heads between frames.

Command: `cd ai && python -m beatpilot.agents.vision --chart ../charts/<id>.json --fps <fps>`
(speed 0.6 px/ms, no latency). Date: 2026-12-15.

## 60 fps (target ≥ 95 %)

| Song | Level | BPM | Judgments (N) | Misses | Accuracy | Score | Runtime |
|---|---|---|---|---|---|---|---|
| Paper Lantern Drift | 2 | 100 | 96 | 0 | 100.00 % | 1,000,000 | 15 s |
| Morning Circuit | 4 | 118 | 174 | 0 | 100.00 % | 1,000,000 | 19 s |
| Glass Horizon | 6 | 132 | 262 | 0 | 100.00 % | 1,000,000 | 17 s |
| Prism Runner | 8 | 150 | 492 | 0 | 100.00 % | 1,000,000 | 10 s |
| Kilowatt Comet | 10 | 170 | 689 | 0 | 100.00 % | 1,000,000 | 27 s |

## 30 fps

| Song | Level | BPM | Judgments (N) | Misses | Accuracy | Score | Runtime |
|---|---|---|---|---|---|---|---|
| Paper Lantern Drift | 2 | 100 | 96 | 0 | 100.00 % | 1,000,000 | 9 s |
| Morning Circuit | 4 | 118 | 174 | 0 | 100.00 % | 1,000,000 | 6 s |
| Glass Horizon | 6 | 132 | 262 | 0 | 100.00 % | 1,000,000 | 4 s |
| Prism Runner | 8 | 150 | 492 | 0 | 100.00 % | 1,000,000 | 10 s |
| Kilowatt Comet | 10 | 170 | 689 | 0 | 100.00 % | 1,000,000 | 14 s |

All judgments were PERFECT (|Δ| ≤ 35 ms) in every run. N = taps + 2 × holds.
Runtimes are wall-clock on a shared 2-core machine (render + detect + simulate), so they vary
with load.

## Robustness (Kilowatt Comet, level 10)

The agent is not told the scroll speed or the frame rate; both are measured from the frames.

| Condition | Misses | Accuracy |
|---|---|---|
| 60 fps, speed 0.4 px/ms | 0 | 100.00 % |
| 60 fps, speed 1.0 px/ms | 0 | 100.00 % |
| 60 fps, speed 1.5 px/ms | 0 | 100.00 % |
| 60 fps, 40 ms simulated input latency, `--latency 40` compensation | 0 | 100.00 % |
| 30 fps, speed 1.2 px/ms | 0 | 100.00 % |

## Why it is accurate

- Note heads are found by colour masks on the lane strip only (rows above the effects area,
  every 4th column), then connected components; judge-line splits are merged.
- Speed = median of per-track displacement over the longest clean baseline, so pixel rounding
  error shrinks as a note travels.
- Each press is issued on the frame closest to the predicted hit time (frame-quantisation aware:
  worst case ±half a frame = ±8.3 ms at 60 fps, ±16.7 ms at 30 fps, both inside PERFECT).
- Holds stay down until the hold body's top edge reaches the judge line, minus a small lead that
  is well inside the 110 ms release tolerance.
