# Web ↔ Python pixel parity

The vision AI is trained on frames from the Python renderer (`ai/beatpilot/render.py`) and plays
the web game (`game/src/render`, `PlayfieldRenderer`). SPEC §5/§5.1 says the two must produce
**identical** playfield pixels. This harness proves it automatically.

## How it works

| File | Role |
|---|---|
| `scripts/parity/make_scenes.py` | Generates `scenes.json`: 25 hand-made scenes + 200 seeded random scenes |
| `scripts/parity/scenes.json` | Shared scene list (now, speed, pressed lanes, note states, effect events) |
| `scripts/parity/render_web.mjs` | Bundles `game/src/render/index.ts` with esbuild and renders each scene in Node with **node-canvas** (Cairo); writes PNGs |
| `scripts/parity/compare.py` | Renders the same scenes with `render_frame`, compares pixel by pixel, writes `out/report.json` and diff images |
| `ai/tests/test_parity.py` | pytest wrapper; skips if Node / node-canvas / esbuild are unavailable |

Nothing in `game/` is modified: the harness has its own `scripts/parity/package.json`
(devDependencies `canvas`, `esbuild`).

Three checks for each scene:

1. **spec**: web with `hud:false, effects:false` at DPR 1 vs Python, **full 480×720 frame**
   (background, separators, highlights, hold bodies, heads and judge line).
2. **note**: web with HUD, effects and key labels on (what players see) vs Python in the **note
   area** `y < 640, x ∈ [80, 400)`. This shows that HUD and effects never leak into the note area.
3. **dpr2** (hand-made scenes): web at `devicePixelRatio = 2`. Every 2×2 block must be one colour,
   and the downsampled image must equal the Python frame.

### Run it

```bash
cd scripts/parity && npm install            # once (node-canvas has prebuilt binaries)
node scripts/parity/render_web.mjs          # → scripts/parity/out/web/*.png
python scripts/parity/compare.py            # → out/report.json, out/diff/*.png (web | python | diff)
cd ai && python -m pytest tests/test_parity.py   # same thing, as a test (~25 s)
```

Diff images show `web | python | mismatch mask` side by side. Mismatched pixels are red, and the
rest is the Python frame dimmed.

## Scenes

The hand-made scenes target the §5.1 edge cases:

- **Taps**: basic heights and `now == t` (head bottom edge on 612, judge line drawn over it).
- **Exact half-pixel ties**: `.5` above and below the line at speed 0.5. Also fractional `now` at
  speed 1.0, `(t-now)*0.6` values such as 1.5/4.5/7.5, and near-ties at `now = 999.1666…`.
- **Clipping at the top**: `yb = 1, 9, 17, 18` give partial heads. `yb ≤ 0` (including 0.4 → 0)
  is fully off-screen.
- **Late unjudged heads**: up to 110 ms late, below the judge line. At speed 2.0 they clip at the
  canvas bottom.
- **Judged taps**: PERFECT, GREAT and MISS taps are hidden.
- **Holds in every state**: unjudged (body + head, tail above the canvas); active/holding (body
  `[yb_tail, 612)`, no head, also at fractional `now` and with the tail at or below the line, giving
  an empty or 1-row body); finished, broken, head-MISS and released (all hidden); head and tail
  both on `.5` ties.
- **Pressed lanes**: single and all, with effect events, hit flashes, judgment popup and HUD drawn.
- Dense mixed frame, and non-default speed 1.3.
- `informational_miss_head_holding`: an engine state that cannot happen (see finding 1). It is
  reported but does not fail the test. Since the 2026-12-15 fix it matches (0 mismatched pixels).

The 200 fuzz scenes (seed 20261214) use random speed (0.45–1.25), random fractional `now` and
reachable note states in all four lanes.

### Sensitivity check

To confirm the comparison catches real bugs, the Python side was mutated temporarily (in memory,
`render.py` unchanged) and the test was re-run:

- Banker's `round()` instead of `floor(x+0.5)`: 18 scenes fail, including every tie scene
  (re-checked 2026-12-15: still 18).
- Hold body 46 px instead of 48 px: 200 scenes fail.

## Results (re-run 2026-12-15 against the current renderers)

The full harness was re-run: `node render_web.mjs` took 9.8 s (475 PNGs),
`compare.py` 4.4 s, and `pytest tests/test_parity.py` 16 s (2 passed). With `node` off `PATH` the
test reports 2 skipped. It also skips when `node_modules/{canvas,esbuild}`, `render_web.mjs` or
OpenCV are missing, or when the node-canvas binary cannot load. A missing `scenes.json` is
regenerated.

| Check | Scenes | Mismatched pixels |
|---|---|---|
| spec (full frame, DPR 1) | 224 reachable | **0** |
| note area (HUD + effects on) | 224 reachable | **0** |
| DPR 2 (2×2-uniform + equal) | 24 reachable | **0** |
| informational (unreachable state) | 1 | **0** (8,544 before the finding 1 fix) |

About 131 M pixels were compared in total (224 × (345,600 + 204,800), plus 24 DPR-2 frames). **The web renderer matches SPEC §5.1 pixel for pixel.**
I found no mismatches inside the spec contract, so there are no web-renderer bugs to report.

## Findings and notes

1. **MISS head with `holding = true` (unreachable): the renderers disagreed. Resolved
   2026-12-15.**
   - `game/src/render/playfield.ts`, `buildNoteDrawList`: `active` requires `ns.head !== 'MISS'`,
     so the web side draws nothing.
   - `ai/beatpilot/render.py`, `render_frame`: the branch `elif is_hold and holding and tail is None`
     does not check the head judgment, so Python draws the body `[yb_tail, 612)`.
   - Example: scene `informational_miss_head_holding` (lane 0, `t=1900, dur=400, now=2000`).
     At pixel (96, 432), web gave `#0b0f1a` and Python gave `#28637a`.
   - Both judges set `holding` only after a non-MISS head, so this never happens in play. SPEC
     §5.1 ("missed holds are not drawn") favours the TS behaviour.
   - Fix: `render.py` now requires `head != "MISS"` for the active-hold branch, so a hold with a
     MISS head is never drawn, as in TS. `test_render.py::test_miss_head_hold_never_drawn_even_if_holding`
     covers it. Re-running `compare.py` against the existing web PNGs gave 225 scenes, 0 failing,
     **0 informational mismatches** (was 8,544), and 123.8 M pixels compared.
2. **Look-ahead cut-off (equivalent).** TS stops iterating at the first note with
   `t - now > 612/speed + 1` and relies on the SPEC §2 sort order. Python scans every note.
   Results are the same for sorted charts. An unsorted note list could differ, but that is outside
   the chart contract.
3. **Fractional devicePixelRatio breaks pixel exactness.** At DPR 1.5, a one-note frame contains
   6 distinct colours, not 4. Anti-aliased edges appear, for example the separator at x=79 → 118.5
   device px and the head edge at y=609 → 913.5 device px. DPR 1 and 2 are exact. The vision agent
   should therefore read the canvas at its logical 480×720 size (or at an integer DPR, downsampled).
   It should not use a screenshot taken at 125%/150% scaling.
4. Headless note (cosmetic only): under node-canvas, the HUD combo number (`800 28px` with the
   `FONT_STACK` font stack) renders smaller than expected, probably a Cairo font fallback. This is
   in the gutter, outside the parity area, and was not checked in a real browser.
