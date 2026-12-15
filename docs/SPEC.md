# BeatPilot — Shared Specification (source of truth)

BeatPilot = a 4-lane browser rhythm game (TypeScript, `game/`) + AI players that learn to play it
(Python, `ai/`). **The TS game and the Python simulator MUST implement the rules below identically.**
Any rule change happens here first. Numeric constants live in `spec/rules.json` (both sides read/mirror it).

## 1. Lanes & keys
- 4 lanes, index 0..3, default keys `D F J K`.

## 2. Chart format (`spec/chart.schema.json`, files in `charts/*.json`)
```json
{
  "version": 1,
  "meta": { "id": "neon-drive", "title": "Neon Drive", "artist": "BeatPilot Synth",
            "bpm": 128, "offsetMs": 0, "level": 5, "lengthMs": 60000,
            "audio": { "type": "synth", "seed": 7, "style": "electro" } },
  "notes": [ { "t": 1875, "lane": 0, "type": "tap" },
             { "t": 2343, "lane": 2, "type": "hold", "dur": 468 } ]
}
```
- `t` = hit time in ms from song start (integer). Notes sorted by `t` then `lane`.
- `type`: `"tap"` or `"hold"`; holds have `dur` ≥ 100 ms.
- No two notes overlap in the same lane (a lane's next note `t` > previous note `t + (dur||0) + 60`).
- `audio.type`: `"synth"` (generated from chart, no copyrighted audio) or `"file"` with `"src"`.

## 3. Judgment (window values in `spec/rules.json`)
| Judgment | |delta| ≤ (ms) | weight |
|---|---|---|
| PERFECT | 35 | 1.0 |
| GREAT | 70 | 0.7 |
| GOOD | 110 | 0.3 |
| MISS | otherwise | 0 |

`delta = pressTime - note.t` (negative = early).
- **Press** in lane L at time p: candidate = earliest *unjudged head* in lane L with `|p - t| ≤ 110`.
  If found → judge by |delta|. If none → ignored (no penalty, "ghost tap").
- **Auto-miss**: an unjudged head with `now - t > 110` becomes MISS (and its hold tail MISS too).
- **Hold**: head judged like a tap. After a non-MISS head the hold is *active*. Tail judgment:
  - released at time r with `r < t + dur - 110` → tail MISS ("hold break")
  - otherwise (held until ≥ `t + dur - 110`, or still held at `t+dur`) → tail PERFECT, judged at
    `min(r, t+dur)`; when still held, the tail is judged automatically when `now ≥ t + dur`.
- Total judgments `N = taps + 2 * holds`.

### 3.1 Canonical tie-break rules (both engines MUST follow)
1. `input(ev)` first runs `update(ev.t)`; those events are scored before the input's own judgment.
2. Inside `update(now)`: candidate events are ordered by **due time** (auto-miss due `t+110`, fires when
   `now > due`; auto tail completion due `t+dur`, fires when `now ≥ due`). Equal due time → tail completion
   first, then note index, then head before tail. A missed hold head is immediately followed by its tail MISS.
3. Event `time`: press → press time; release → `min(r, t+dur)`; auto-miss → the `now` of the update that
   found it; auto tail completion → `t+dur`. `delta` is null for tails and auto-misses.
4. Hold head hit at/after the hold end (dur < 110) → tail PERFECT immediately, time = press time.
5. Ignored inputs (no event, no penalty): ghost tap; key-up with no active hold; **key-down in a lane whose
   hold is still active**; invalid lane.
6. Exact integer scoring (no float summation): weights as integers ×1000 (W_P=1000, W_G=700, W_Gd=300,
   W_M=0); `W = Σ count·w` (order P, G, Gd, M); `score = floor((2·1_000_000·W + 1000·N) / (2000·N))`
   (= round-half-up of 1e6·W/(1000N), integer division); `accuracy = W·100 / (1000·N)` (single division);
   rank compare with 1e-9 tolerance; N = 0 → score 0, accuracy 0. (Float summation gave 448437 instead of
   448438 for 15P/14G/13Gd/22M — caught by golden tests.)

## 4. Score
- `accuracy = 100 * Σweight / N` (shown with 2 decimals).
- `score = round(1_000_000 * Σweight / N)`.
- Combo +1 on every non-MISS judgment (heads and tails), reset to 0 on MISS. Track `maxCombo`.
- Rank by accuracy: S ≥ 95, A ≥ 90, B ≥ 80, C ≥ 70, else D. "FULL COMBO" if no MISS.

## 5. Playfield rendering (Web and Python renderer MUST match — the vision AI relies on it)
- Logical canvas 480×720 px, background `#0b0f1a`.
- Lanes: width 80, x0 = 80 + 80*i (lanes occupy x∈[80,400)). Lane separators `#1f2a44` 2px.
- Judge line: y = 612, color `#ff4d6d`, 4 px thick (y 610..613).
- Notes: rectangles 72×18 px, centred in lane (x0+4 .. x0+76). The note's **bottom edge** is at the
  judge line when `now == t`. y_bottom = 612 - (t - now) * speed. Default `speed = 0.6 px/ms`.
- Note colors: lanes 0,3 `#4cc9f0`; lanes 1,2 `#f1faee`. Hold body: same color at 45% alpha
  (premultiplied over background), width 48 px centred, from head up to tail.
- Effects (judgment text, hit flashes) are drawn ONLY in the area y > 640 or as lane key-press
  highlights at y ∈ [640,720]. Nothing else is drawn in the note area y < 600 except notes, lanes.
- HUD (score, combo, accuracy) is drawn OUTSIDE the lanes (x < 80 or x ≥ 400).

### 5.1 Pixel-exact rules (fixed by the Python renderer, web must match)
- `y_bottom = floor(612 - (t-now)*speed + 0.5)`; note rows `[yb-18, yb)`, cols `[x0+4, x0+76)`.
- Separators at cols `[b-1, b+1)` for b = 80,160,240,320,400, full height.
- Judge line rows `[610,614)`, x ∈ [80,400), drawn last (over notes).
- Hold body cols `[x0+16, x0+64)`, rows `[yb_tail, yb_head)`, color `round(0.45*fg+0.55*bg)` opaque;
  head drawn over it. While holding: no head, body rows `[yb_tail, 612)`.
- Judged taps and missed/finished/broken holds are not drawn.
- Pressed highlight: lane color 25% over bg, cols `[x0+1, x0+79)`, rows `[640,720)`.
- Order: background/separators → highlights → hold bodies → heads → judge line → effects/HUD.

## 6. Audio (synth)
Generated from the chart itself so music is always in sync and copyright-free:
kick on every beat (from bpm/offset), hi-hat on off-beats, a pluck tone per note (pitch from lane +
seed-based scale), sustained pad for holds. Same seed ⇒ same song.

## 7. Replay format (`*.replay.json`)
`{ "chartId": "...", "player": "human|autoplay|vision|rl", "events": [ {"t": ms, "lane": 0, "down": true} ] }`
Feeding a replay into either the TS engine or the Python sim must produce identical results
(golden tests in `spec/golden/`).
