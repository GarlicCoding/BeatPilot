"""Generate scripts/parity/scenes.json — the shared scene list for the pixel-parity test.

Both renderers read the same JSON: render_web.mjs (TS PlayfieldRenderer via node-canvas) and
compare.py (ai/beatpilot/render.py). Re-run after editing: ``python scripts/parity/make_scenes.py``.

Scene schema::

    {"name": str, "now": float, "speed": float, "pressed": [bool]*4,
     "notes": [{"t", "lane", "type", "dur", "head", "tail", "holding"}],   # sorted by t, lane
     "effects": [JudgmentEvent...], "informational": bool, "why": str}

``informational`` scenes use engine states that the judge can never produce; mismatches there are
reported but do not fail the test.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

OUT = Path(__file__).with_name("scenes.json")
JUDGE_Y = 612


def tap(t, lane, head=None):
    return {"t": t, "lane": lane, "type": "tap", "dur": 0, "head": head, "tail": None,
            "holding": False}


def hold(t, lane, dur, head=None, tail=None, holding=False):
    return {"t": t, "lane": lane, "type": "hold", "dur": dur, "head": head, "tail": tail,
            "holding": holding}


def scene(name, now, notes, speed=0.6, pressed=(False,) * 4, effects=(), why="",
          informational=False):
    notes = sorted(notes, key=lambda n: (n["t"], n["lane"]))
    return {"name": name, "now": now, "speed": speed, "pressed": list(pressed),
            "notes": notes, "effects": list(effects), "why": why,
            "informational": informational}


def ev(time, lane, judgment, part="head", delta=0, idx=0):
    return {"time": time, "noteIndex": idx, "lane": lane, "part": part, "judgment": judgment,
            "delta": delta}


def t_for_yb(yb_float, now, speed):
    """Inverse of y_bottom = 612 - (t-now)*speed."""
    return now + (JUDGE_Y - yb_float) / speed


def handmade():
    S = []
    S.append(scene("empty", 0, [], why="static layer only"))
    S.append(scene("taps_basic", 1000, [tap(1100, 0), tap(1300, 1), tap(1500, 2), tap(1900, 3)],
                   why="taps at several heights, integer y"))
    S.append(scene("taps_at_judge_line", 2000, [tap(2000, i) for i in range(4)],
                   why="now == t: bottom edge on y=612, judge line over the head"))
    S.append(scene("ties_speed05_above", 0, [tap(1, 0), tap(3, 1), tap(5, 2), tap(201, 3)],
                   speed=0.5, why="exact .5 ties above the line: 611.5, 610.5, 609.5, 511.5"))
    S.append(scene("ties_speed05_below", 100, [tap(99, 0), tap(97, 1), tap(95, 2), tap(9, 3)],
                   speed=0.5, why="exact .5 ties below the line (late notes): 612.5 ... 657.5"))
    S.append(scene("ties_fractional_now", 1000.5, [tap(1100, 0), tap(1201, 1), tap(1302, 2),
                                                    tap(1000, 3)],
                   speed=1.0, why="fractional now gives .5 ties with speed 1.0"))
    S.append(scene("ties_speed06", 1000, [tap(1002.5, 0), tap(1007.5, 1), tap(1012.5, 2),
                                           tap(995, 3)],
                   why="(t-now)*0.6 = 1.5, 4.5, 7.5, -3 (float rounding of 0.6)"))
    S.append(scene("near_ties_fractional", 999.1666666667,
                   [tap(1000, 0), tap(1250, 1), tap(1333, 2), tap(1417, 3)],
                   why="non-integer y just around .5"))
    S.append(scene("clip_top_partial", 0,
                   [tap(t_for_yb(y, 0, 0.6), i) for i, y in enumerate([1, 9, 17, 18])],
                   why="heads with yb = 1, 9, 17, 18: partially / exactly at the top edge"))
    S.append(scene("clip_top_offscreen", 0,
                   [tap(t_for_yb(y, 0, 0.6), i) for i, y in enumerate([0, -1, -5, 0.4])],
                   why="heads with yb <= 0 (and 0.4 -> 0): fully off-screen"))
    S.append(scene("late_unjudged", 5000, [tap(4890, 0), tap(4950, 1), tap(4999, 2),
                                           tap(4900, 3)],
                   why="unjudged heads up to 110 ms late, below the judge line"))
    S.append(scene("clip_bottom_fast", 5000, [tap(4890, 0), tap(4945, 1), tap(4950, 2)],
                   speed=2.0, why="late heads at speed 2.0 reaching/clipping the canvas bottom"))
    S.append(scene("judged_taps_hidden", 3000, [tap(2990, 0, "PERFECT"), tap(3010, 1, "GREAT"),
                                                tap(3050, 2, "MISS"), tap(3200, 3)],
                   why="judged taps are not drawn"))
    S.append(scene("hold_unjudged", 1000, [hold(1400, 0, 500), hold(1100, 1, 300),
                                           hold(1700, 2, 120), hold(1000, 3, 700)],
                   why="body under head, various lengths"))
    S.append(scene("hold_unjudged_clip_top", 1000, [hold(1500, 0, 2000), hold(1950, 1, 300),
                                                    hold(1200, 3, 4000)],
                   why="tails far above the canvas, head near the top"))
    S.append(scene("hold_holding", 2000, [hold(1900, 0, 400, "PERFECT", None, True),
                                          hold(1950, 1, 1500, "GREAT", None, True),
                                          hold(1990, 2, 150, "GOOD", None, True),
                                          hold(1800, 3, 300, "PERFECT", None, True)],
                   pressed=(True,) * 4, why="active holds: body [yb_tail, 612), no head"))
    S.append(scene("hold_holding_tail_at_or_below_line", 2000,
                   [hold(1700, 0, 300, "PERFECT", None, True),
                    hold(1600, 1, 390, "PERFECT", None, True),
                    hold(1500, 2, 501, "PERFECT", None, True)],
                   pressed=(True, True, True, False),
                   why="t+dur <= now (+/-): empty or 1-row body"))
    S.append(scene("hold_holding_fractional", 2000.3,
                   [hold(1950, 0, 333, "PERFECT", None, True),
                    hold(1999, 3, 1001, "GREAT", None, True)],
                   pressed=(True, False, False, True), why="active holds at fractional now"))
    S.append(scene("hold_finished_states_hidden", 3000,
                   [hold(2500, 0, 400, "PERFECT", "PERFECT", False),
                    hold(2800, 1, 400, "GREAT", "MISS", False),
                    hold(2850, 2, 400, "MISS", "MISS", False),
                    hold(2900, 3, 300, "PERFECT", None, False)],
                   why="finished / broken / missed / released holds are not drawn"))
    S.append(scene("hold_head_and_tail_ties", 0,
                   [hold(1, 0, 4, None), hold(3, 1, 200, None), hold(201, 2, 2, None)],
                   speed=0.5, why="head and tail y both on .5 ties"))
    S.append(scene("pressed_lanes", 500, [tap(600, 0), tap(700, 2)],
                   pressed=(True, False, True, False), why="pressed highlights in [640,720)"))
    S.append(scene("pressed_all_with_effects", 4000,
                   [tap(4100, 0), hold(3900, 1, 600, "PERFECT", None, True), tap(4300, 3)],
                   pressed=(True,) * 4,
                   effects=[ev(3900, 1, "PERFECT", delta=0, idx=1),
                            ev(3950, 2, "GREAT", delta=-40, idx=2),
                            ev(3990, 0, "GOOD", delta=95, idx=0)],
                   why="effects + HUD on top: note area must be unaffected"))
    S.append(scene("dense_mix", 10000.4, [
        tap(10050, 0), tap(10180, 1), hold(10230, 2, 400), tap(10420, 3), tap(10500, 0),
        hold(10650, 1, 250), tap(10800, 2), tap(10950, 3), tap(9960, 1),
        hold(9800, 3, 500, "PERFECT", None, True)],
        pressed=(False, False, False, True), why="busy frame"))
    S.append(scene("speed_1_3", 777.7, [tap(800, 0), hold(900, 1, 222), tap(1111, 2),
                                         tap(1200, 3)],
                   speed=1.3, why="non-default speed"))
    S.append(scene("informational_miss_head_holding", 2000,
                   [hold(1900, 0, 400, "MISS", None, True)],
                   informational=True,
                   why="unreachable engine state (MISS head never sets holding): Python draws "
                       "body, TS skips it"))
    return S


def fuzz(n=200, seed=20261214):
    rng = random.Random(seed)
    S = []
    for k in range(n):
        speed = rng.choice([0.6, 0.6, 0.6, 0.45, 0.5, 0.8, 1.0, 1.25])
        now = round(rng.uniform(0, 60000), rng.choice([0, 1, 3, 6]))
        notes = []
        for lane in range(4):
            # walk forward in this lane, respecting the 60 ms gap rule
            t = now - rng.uniform(0, 300)
            while t < now + 612 / speed + 200:
                if rng.random() < 0.3:
                    dur = rng.randint(100, 1500)
                    late = t < now - 110
                    st = rng.random()
                    if t + dur < now - 110 or (late and st < 0.5):
                        n = hold(round(t), lane, dur, "MISS", "MISS", False)
                    elif t <= now and st < 0.7:
                        n = hold(round(t), lane, dur, "PERFECT", None, True)
                    elif t <= now and st < 0.85:
                        n = hold(round(t), lane, dur, "GREAT", "PERFECT", False)
                    else:
                        n = hold(round(t), lane, dur)
                    notes.append(n)
                    t += dur + rng.uniform(61, 600)
                else:
                    judged = t < now and rng.random() < 0.6
                    notes.append(tap(round(t), lane, "PERFECT" if judged else None))
                    t += rng.uniform(61, 600)
        notes = [n for n in notes if not (n["head"] is None and n["t"] < now - 110)]
        pressed = [rng.random() < 0.3 for _ in range(4)]
        for n in notes:
            if n["holding"]:
                pressed[n["lane"]] = True
        S.append(scene(f"fuzz_{k:03d}", now, notes, speed=speed, pressed=pressed,
                       why="random reachable state"))
    return S


def main() -> None:
    scenes = handmade() + fuzz()
    OUT.write_text(json.dumps({"version": 1, "scenes": scenes}, indent=1) + "\n")
    print(f"wrote {len(scenes)} scenes to {OUT}")


if __name__ == "__main__":
    main()
