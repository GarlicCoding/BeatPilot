#!/usr/bin/env python3
"""Golden cross-implementation test data for BeatPilot (module X2).

Two outputs, both consumed by ``game/src/golden.test.ts`` (TypeScript engine) and
``ai/tests/test_golden.py`` (Python engine):

``spec/golden/handcrafted.json``
    ~40 adversarial cases written from docs/SPEC.md alone. The per-note head/tail judgments and
    the combo values below were derived by hand; counts / score / accuracy / rank are then pure
    SPEC §4 arithmetic done with exact fractions (no engine code is involved).

``spec/golden/fuzz.json``
    Random (seeded, reproducible) valid charts + replays, with the *Python* engine's results
    (per-note judgments, score state and the full judgment event stream) stored so that the TS
    test can check the two engines agree bit for bit.

Replay protocol shared by every consumer (documented in each file's ``protocol`` field)::

    engine = JudgeEngine(chart)
    for ev in events:                # file order; already sorted by t (stable)
        engine.update(ev.t)
        engine.input(ev)             # (t, lane, down)
    engine.update(endTime)

Usage::

    python scripts/golden_gen.py                 # write both files
    python scripts/golden_gen.py --fuzz 200 --seed 1
    python scripts/golden_gen.py --check         # verify files are up to date (CI)
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from fractions import Fraction
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "spec" / "golden"
RULES = json.loads((ROOT / "spec" / "rules.json").read_text(encoding="utf-8"))

PROTOCOL = (
    "for ev in events (file order): engine.update(ev.t); engine.input(ev). "
    "Finally engine.update(endTime)."
)
J = {"P": "PERFECT", "G": "GREAT", "D": "GOOD", "M": "MISS"}
WEIGHT = {
    "PERFECT": Fraction(1), "GREAT": Fraction(7, 10), "GOOD": Fraction(3, 10), "MISS": Fraction(0),
}
# Guard: the exact weights above must equal spec/rules.json.
assert all(float(WEIGHT[k]) == RULES["weights"][k] for k in WEIGHT), "weights changed in rules.json"


# --------------------------------------------------------------------------------------- helpers
def make_chart(cid: str, notes: list[tuple]) -> dict[str, Any]:
    """notes: (t, lane) for taps, (t, lane, dur) for holds. Must already be sorted by (t, lane)."""
    out = []
    for n in notes:
        if len(n) == 2:
            out.append({"t": n[0], "lane": n[1], "type": "tap"})
        else:
            out.append({"t": n[0], "lane": n[1], "type": "hold", "dur": n[2]})
    keys = [(n["t"], n["lane"]) for n in out]
    assert keys == sorted(keys), f"{cid}: notes not sorted"
    end = max((n["t"] + n.get("dur", 0) for n in out), default=0)
    return {
        "version": 1,
        "meta": {
            "id": cid, "title": cid, "artist": "golden", "bpm": 120, "offsetMs": 0, "level": 1,
            "lengthMs": end + 1000, "audio": {"type": "synth", "seed": 1, "style": "test"},
        },
        "notes": out,
    }


def tap(t: int, lane: int, hold: int = 20) -> list[tuple]:
    """A key press at t released ``hold`` ms later."""
    return [(t, lane, True), (t + hold, lane, False)]


def down(t: int, lane: int) -> list[tuple]:
    return [(t, lane, True)]


def up(t: int, lane: int) -> list[tuple]:
    return [(t, lane, False)]


def events_of(*parts: list[tuple]) -> list[dict[str, Any]]:
    evs = [e for p in parts for e in p]
    evs = sorted(evs, key=lambda e: e[0])  # stable: equal times keep the written order
    return [{"t": t, "lane": lane, "down": d} for t, lane, d in evs]


def rank_of(acc: Fraction) -> str:
    for letter, thr in RULES["ranks"]:
        if acc >= thr:
            return letter
    return RULES["ranks"][-1][0]


def expected_from(chart: dict, judg: list[str], max_combo: int, combo: int) -> dict[str, Any]:
    """Build the expected block from hand-derived per-note judgments ("P", "D/P", ...)."""
    notes = chart["notes"]
    assert len(judg) == len(notes), "one judgment string per note"
    per_note, counts = [], {k: 0 for k in WEIGHT}
    for n, s in zip(notes, judg, strict=True):
        parts = s.split("/")
        if n["type"] == "hold":
            assert len(parts) == 2, f"hold needs head/tail: {s}"
            head, tail = J[parts[0]], J[parts[1]]
            counts[head] += 1
            counts[tail] += 1
        else:
            assert len(parts) == 1, f"tap has no tail: {s}"
            head, tail = J[parts[0]], None
            counts[head] += 1
        per_note.append({"head": head, "tail": tail})
    total = sum(2 if n["type"] == "hold" else 1 for n in notes)
    wsum = sum(WEIGHT[k] * c for k, c in counts.items())
    ratio = wsum / total if total else Fraction(0)
    exact_score = RULES["maxScore"] * ratio
    score = int(exact_score + Fraction(1, 2))  # floor(x + 0.5) == round half up, exact
    acc = 100 * ratio
    assert combo <= max_combo <= total - counts["MISS"]
    return {
        "notes": per_note,
        "counts": counts,
        "total": total,
        "judged": total,
        "score": score,
        "scoreExact": str(exact_score),
        "accuracy": float(acc),
        "accuracyExact": str(acc),
        "maxCombo": max_combo,
        "combo": combo,
        "rank": rank_of(acc),
        "fullCombo": counts["MISS"] == 0,
    }


CASES: list[dict[str, Any]] = []


def case(name: str, desc: str, notes: list[tuple], events: list[dict], judg: list[str],
         max_combo: int, combo: int, ambiguous: str | None = None) -> None:
    chart = make_chart(name, notes)
    end = max(n["t"] + n.get("dur", 0) for n in chart["notes"]) + 1000
    c = {"name": name, "description": desc, "chart": chart, "events": events, "endTime": end,
         "expected": expected_from(chart, judg, max_combo, combo)}
    if ambiguous:
        c["ambiguous"] = ambiguous
    CASES.append(c)


# ----------------------------------------------------------------------------- handcrafted cases
# Notation: P=PERFECT G=GREAT D=GOOD M=MISS; holds are "head/tail".
def build_handcrafted() -> list[dict[str, Any]]:
    CASES.clear()
    six = [(1000, 0), (2000, 1), (3000, 2), (4000, 3), (5000, 0), (6000, 1)]
    case("window_early_boundaries",
         "deltas -35,-36,-70,-71,-110,-111: inclusive boundaries; -111 is a ghost tap, "
         "note auto-misses",
         six, events_of(tap(965, 0), tap(1964, 1), tap(2930, 2), tap(3929, 3), tap(4890, 0),
                        tap(5889, 1)),
         ["P", "G", "G", "D", "D", "M"], 5, 0)
    case("window_late_boundaries",
         "deltas +35,+36,+70,+71,+110,+111; +111 press comes after the auto-miss and is a ghost",
         six, events_of(tap(1035, 0), tap(2036, 1), tap(3070, 2), tap(4071, 3), tap(5110, 0),
                        tap(6111, 1)),
         ["P", "G", "G", "D", "D", "M"], 5, 0)
    case("exact_hits_all_lanes", "delta 0 in every lane",
         [(1000, 0), (1100, 1), (1200, 2), (1300, 3)],
         events_of(tap(1000, 0), tap(1100, 1), tap(1200, 2), tap(1300, 3)),
         ["P", "P", "P", "P"], 4, 4)
    case("ghost_taps_ignored",
         "presses with no candidate head (empty lane, too early, after judged) have no effect "
         "on score/combo",
         [(1000, 0), (1500, 1)],
         events_of(tap(500, 2), tap(700, 0), tap(1000, 3), tap(1000, 0), tap(1300, 0), tap(1350, 1),
                   tap(1500, 1), tap(1800, 1)),
         ["P", "P"], 2, 2)
    case("ghost_at_minus_111_then_hit", "a ghost tap must not consume or penalise the note",
         [(1000, 0)], events_of(tap(889, 0, 11), tap(1000, 0)), ["P"], 1, 1)
    case("double_press_steals_next",
         "second press 40ms after a hit is within -110 of the next note (gap 150) -> "
         "next note GOOD",
         [(1000, 0), (1150, 0)], events_of(tap(1000, 0, 10), tap(1040, 0, 10), tap(1150, 0)),
         ["P", "D"], 2, 2)
    case("repress_after_hit_is_ghost", "re-press after a hit, next note out of window -> ghost",
         [(1000, 0), (1400, 0)], events_of(tap(1000, 0, 10), tap(1030, 0, 10), tap(1400, 0)),
         ["P", "P"], 2, 2)
    case("earliest_head_wins_not_closest",
         "notes 1000/1100, press 1090: earliest unjudged head (delta 90 GOOD), not the closer one",
         [(1000, 0), (1100, 0)], events_of(tap(1090, 0, 5), tap(1100, 0)), ["D", "P"], 2, 2)
    case("good_edge_beats_closer_great",
         "press at +110 of note A is GOOD for A even though next note B is at delta -60",
         [(1000, 0), (1170, 0)], events_of(tap(1110, 0, 10)), ["D", "M"], 1, 0)
    case("expired_head_skipped",
         "press at 1115: note@1000 already past +110 (auto-miss), note@1100 gets delta +15",
         [(1000, 0), (1100, 0)], events_of(tap(1115, 0)), ["M", "P"], 1, 1)
    case("one_press_two_candidates",
         "single press judges only the earliest head; second auto-misses",
         [(1000, 1), (1100, 1)], events_of(tap(1060, 1)), ["G", "M"], 1, 0)
    case("chord_three_lanes", "chord in lanes 0,1,3 with staggered presses; ghost in lane 2",
         [(1000, 0), (1000, 1), (1000, 3)],
         events_of(tap(1000, 0), tap(1000, 2), tap(1030, 1), tap(1050, 3)), ["P", "P", "G"], 3, 3)
    case("chord_partial", "chord with one lane missed, then a later hit",
         [(1000, 0), (1000, 1), (2000, 2)], events_of(tap(1000, 0), tap(2000, 2)),
         ["P", "M", "P"], 1, 1)
    case("wrong_lane", "press in the wrong lane is a ghost; note auto-misses",
         [(1000, 0)], events_of(tap(1000, 1)), ["M"], 0, 0)
    case("early_press_held_through_note",
         "key down at -200 (ghost) and held: holding never hits a tap",
         [(1000, 0)], events_of(down(800, 0), up(1300, 0)), ["M"], 0, 0)
    case("key_held_across_next_tap",
         "only key-down edges judge; staying down does not hit the next tap",
         [(1000, 0), (1300, 0)], events_of(down(1000, 0), up(1500, 0)), ["P", "M"], 1, 0)
    case("release_without_press",
         "key-ups with no active hold (incl. before any press) are ignored",
         [(1000, 0), (2000, 1)],
         events_of(up(500, 0), up(900, 2), tap(1000, 0, 10), up(1500, 0), tap(2000, 1, 50)),
         ["P", "P"], 2, 2)
    case("hold_full", "hold pressed on time and released after the end: tail auto PERFECT at t+dur",
         [(1000, 0, 500)], events_of(down(1000, 0), up(1600, 0)), ["P/P"], 2, 2)
    case("hold_release_at_tolerance", "release at exactly t+dur-110 is NOT a break",
         [(1000, 0, 500)], events_of(down(1000, 0), up(1390, 0)), ["P/P"], 2, 2)
    case("hold_release_1ms_before_tolerance", "release at t+dur-111 is a hold break (tail MISS)",
         [(1000, 0, 500)], events_of(down(1000, 0), up(1389, 0)), ["P/M"], 1, 0)
    case("hold_release_at_end", "release at exactly t+dur", [(1000, 0, 500)],
         events_of(down(1000, 0), up(1500, 0)), ["P/P"], 2, 2)
    case("hold_never_released", "key never released: tail auto-completes PERFECT",
         [(1000, 0, 500)], events_of(down(1000, 0)), ["P/P"], 2, 2)
    case("hold_head_auto_miss", "untouched hold: head MISS and tail MISS (counts 2 misses)",
         [(1000, 2, 500)], [], ["M/M"], 0, 0)
    case("hold_late_press_after_head_expired",
         "pressing inside the body after the head expired: ghost",
         [(1000, 0, 500)], events_of(down(1200, 0), up(1600, 0)), ["M/M"], 0, 0)
    case("hold_head_good_early", "hold head at -110 (GOOD) held to end", [(1000, 3, 500)],
         events_of(down(890, 3), up(1500, 3)), ["D/P"], 2, 2)
    case("short_hold_head_after_end",
         "dur=100 hold hit at +110 (after its end): tail PERFECT at once",
         [(1000, 0, 100)], events_of(down(1110, 0), up(1130, 0)), ["D/P"], 2, 2)
    case("short_hold_instant_release",
         "dur=100, press and release both at t: r >= t+dur-110 -> PERFECT",
         [(1000, 1, 100)], events_of(down(1000, 1), up(1000, 1)), ["P/P"], 2, 2)
    case("hold_early_head_release_at_t", "head -100 (GOOD), released at t (< t+dur-110) -> break",
         [(1000, 0, 300)], events_of(down(900, 0), up(1000, 0)), ["D/M"], 1, 0)
    case("hold_break_then_repress", "after a hold break, re-pressing does not revive the tail",
         [(1000, 0, 600), (2000, 1)],
         events_of(down(1000, 0), up(1200, 0), down(1250, 0), up(1700, 0), tap(2000, 1)),
         ["P/M", "P"], 1, 1)
    case("hold_then_tap_same_lane", "hold released within tolerance, then a tap in the same lane",
         [(1000, 0, 400), (1500, 0)], events_of(down(1000, 0), up(1300, 0), tap(1500, 0)),
         ["P/P", "P"], 3, 3)
    case("hold_with_taps_other_lanes", "taps in other lanes while a hold is active",
         [(1000, 0, 1000), (1200, 1), (1500, 2), (1800, 3)],
         events_of(down(1000, 0), tap(1200, 1), tap(1500, 2), tap(1800, 3), up(2100, 0)),
         ["P/P", "P", "P", "P"], 5, 5)
    case("two_holds_one_breaks",
         "two-lane hold chord; lane1 breaks at 1200, lane0 released at 1450 (ok)",
         [(1000, 0, 500), (1000, 1, 500)],
         events_of(down(1000, 0), down(1000, 1), up(1200, 1), up(1450, 0)),
         ["P/P", "P/M"], 2, 1)
    case("combo_sequence", "P P P M P P -> maxCombo 3, final combo 2",
         [(1000, 0), (1500, 1), (2000, 2), (2500, 3), (3000, 0), (3500, 1)],
         events_of(tap(1000, 0), tap(1500, 1), tap(2000, 2), tap(3000, 0), tap(3500, 1)),
         ["P", "P", "P", "M", "P", "P"], 3, 2)
    case("all_perfect_mixed", "full combo with taps and holds: score 1,000,000, accuracy 100, S",
         [(1000, 0), (1250, 1), (1500, 2, 300), (1500, 3), (2000, 0, 400)],
         events_of(tap(1000, 0), tap(1250, 1), down(1500, 2), tap(1500, 3), up(1800, 2),
                   down(2000, 0), up(2400, 0)),
         ["P", "P", "P/P", "P", "P/P"], 7, 7)
    case("all_miss", "no input at all: score 0, accuracy 0, rank D",
         [(1000, 0), (1200, 1, 300), (1500, 2)], [], ["M", "M/M", "M"], 0, 0)
    # 64 taps, one PERFECT + one GOOD: exact score = 1e6 * 1.3 / 64 = 20312.5 -> half up 20313.
    notes64 = [(1000 + 200 * i, i % 4) for i in range(64)]
    case("score_half_rounds_up",
         "exact score 20312.5 must round half UP to 20313 (Python's banker's round() gives 20312)",
         notes64, events_of(tap(1000, 0), tap(1200 + 110, 1)), ["P", "D"] + ["M"] * 62, 2, 0)
    # 15 P + 14 G + 13 D + 22 M over N=64: exact score 448437.5 -> 448438. A naive float loop
    # (0 + 15*1.0 + 14*0.7 + 13*0.3) gives 28.699999999999996 -> 448437; Python >= 3.12 sum() is
    # compensated and gives 28.7. Engines must not depend on float summation details.
    kinds = ["P"] * 15 + ["G"] * 14 + ["D"] * 13 + ["M"] * 22
    off = {"P": 0, "G": 50, "D": 90}
    case("score_float_summation",
         "15P/14G/13D/22M of 64: exact score 448437.5 must give 448438 (float-summation trap)",
         notes64,
         events_of(*[tap(t + off[k], lane)
                     for (t, lane), k in zip(notes64, kinds, strict=True) if k != "M"]),
         kinds, 42, 0)
    case("rank_boundary_c_70", "3 GREATs: accuracy exactly 70 -> rank C (float 69.999...)",
         [(1000, 0), (1500, 1), (2000, 2)], events_of(tap(1050, 0), tap(1550, 1), tap(2050, 2)),
         ["G", "G", "G"], 3, 3)
    notes9 = [(1000 + 300 * i, i % 4) for i in range(9)]
    case("rank_boundary_a_90", "6 PERFECT + 3 GREAT: accuracy exactly 90 -> rank A",
         notes9,
         events_of(*[tap(t + (0 if i < 6 else -60), lane) for i, (t, lane) in enumerate(notes9)]),
         ["P"] * 6 + ["G"] * 3, 9, 9)
    case("chronology_auto_miss_before_tail",
         "hold 1000..3000 held with no further input; tap@1500 lane1 missed. The miss "
         "(due 1611) happens before the tail (3000) so maxCombo is 1 regardless of how often "
         "update() is called "
         "(a 60fps simulator gets 1; SPEC §7 requires identical results)",
         [(1000, 0, 2000), (1500, 1)], events_of(down(1000, 0)), ["P/P", "M"], 1, 1)
    case("notes_at_song_start", "notes at t=0 and t=50 pressed at 0",
         [(0, 0), (50, 1)], events_of(tap(0, 0), tap(0, 1)), ["P", "G"], 2, 2)
    case("double_down_during_hold",
         "SPEC 3.1.5: a second key-down while the lane's hold is active is ignored; it must not "
         "steal the tap at 1561 (delta -101) nor orphan the active tail",
         [(1000, 0, 500), (1561, 0)],
         events_of(down(1000, 0), down(1460, 0), up(1520, 0), tap(1561, 0)),
         ["P/P", "P"], 3, 3)
    case("equal_due_tail_before_miss",
         "SPEC 3.1.2: hold end 1611 and tap auto-miss due 1501+110=1611 land in one update(); "
         "equal due time -> tail completion first, so the combo reaches 2 before the MISS",
         [(1000, 0, 611), (1501, 1)], events_of(down(1000, 0)), ["P/P", "M"], 2, 0)
    return [dict(c) for c in CASES]


# ------------------------------------------------------------------------------- engine harness
def run_python(chart_dict: dict, events: list[dict], end_time: int) -> dict[str, Any]:
    """Run the Python engine with the shared protocol and return a JSON-able result."""
    sys.path.insert(0, str(ROOT / "ai"))
    from beatpilot.chart import chart_from_dict
    from beatpilot.judge import JudgeEngine

    eng = JudgeEngine(chart_from_dict(chart_dict))
    stream = []
    for ev in events:
        stream += eng.update(ev["t"])
        stream += eng.input(ev["t"], ev["lane"], ev["down"])
    stream += eng.update(end_time)
    s = eng.score
    return {
        "notes": [{"head": ns.head, "tail": ns.tail} for ns in eng.notes],
        "counts": dict(s.counts),
        "total": s.total,
        "judged": s.judged,
        "score": s.score,
        "accuracy": s.accuracy,
        "maxCombo": s.max_combo,
        "combo": s.combo,
        "rank": eng.rank(),
        "fullCombo": eng.full_combo(),
        "events": [[e.time, e.note_index, e.part, e.judgment] for e in stream],
    }


# ----------------------------------------------------------------------------------------- fuzz
BOUNDARY_DELTAS = [-111, -110, -71, -70, -36, -35, 0, 35, 36, 70, 71, 110, 111]


def random_chart(rng: random.Random, cid: str) -> dict[str, Any]:
    grid = rng.choice([1, 5, 50])  # coarse grids create chords / simultaneous events
    n_target = rng.randint(5, 70)
    notes: list[tuple] = []
    lane_free = [rng.randint(0, 400) for _ in range(4)]  # earliest legal t per lane
    t_cursor = 200
    while len(notes) < n_target:
        t_cursor += rng.choice([0, 0, grid, rng.randint(1, 300)])
        t = (t_cursor // grid) * grid
        lanes = [ln for ln in range(4) if lane_free[ln] <= t]
        if not lanes:
            t_cursor += 50
            continue
        k = 1 if rng.random() < 0.7 or len(lanes) < 2 else rng.randint(2, len(lanes))
        for lane in sorted(rng.sample(lanes, k)):
            if rng.random() < 0.3:
                dur = rng.choice([100, 101, 150, rng.randint(100, 900)])
                notes.append((t, lane, dur))
                lane_free[lane] = t + dur + 61
            else:
                notes.append((t, lane))
                lane_free[lane] = t + 61 + rng.choice([0, 0, 50, rng.randint(0, 400)])
    notes.sort(key=lambda n: (n[0], n[1]))
    return make_chart(cid, notes)


def random_replay(rng: random.Random, chart: dict) -> list[dict[str, Any]]:
    """Per lane, build non-overlapping [down, up] intervals aimed at notes, plus ghost taps."""
    by_lane: list[list[dict]] = [[] for _ in range(4)]
    for n in chart["notes"]:
        by_lane[n["lane"]].append(n)
    raw: list[tuple[int, int, int, int]] = []  # (t, lane, seq, isUp)
    for lane in range(4):
        intervals: list[tuple[int, int]] = []
        for n in by_lane[lane]:
            r = rng.random()
            if r < 0.12:
                continue  # skip note entirely
            if r < 0.22:  # ghost tap somewhere before
                g = n["t"] - rng.randint(111, 400)
                intervals.append((g, g + rng.randint(0, 60)))
            delta = rng.choice(BOUNDARY_DELTAS) if rng.random() < 0.5 else rng.randint(-130, 130)
            p = max(0, n["t"] + delta)
            if n["type"] == "hold":
                end = n["t"] + n["dur"]
                tol = RULES["holdReleaseTolerance"]
                rel = rng.choice([end - tol - 1, end - tol, end - tol + 1, end, end + 30,
                                  rng.randint(p, end + 100), p, None])
                u = end + 5000 if rel is None else max(p, rel)
            else:
                u = p + rng.choice([0, 1, 20, rng.randint(0, 150)])
            intervals.append((p, u))
            if rng.random() < 0.08:  # double press shortly after
                q = u + rng.randint(1, 60)
                intervals.append((q, q + 10))
        intervals.sort()
        last_up = -1
        seq = 0
        for d, u in intervals:
            if d <= last_up:  # keep strict down/up alternation per lane
                continue
            raw.append((d, lane, seq, 0))
            raw.append((u, lane, seq, 1))
            last_up = u
            seq += 1
    raw.sort(key=lambda e: (e[0], e[1], e[2], e[3]))
    return [{"t": t, "lane": lane, "down": not is_up} for t, lane, _s, is_up in raw]


def build_fuzz(count: int, seed: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    out = []
    for i in range(count):
        chart = random_chart(rng, f"fuzz-{seed}-{i}")
        events = random_replay(rng, chart)
        end = max(n["t"] + n.get("dur", 0) for n in chart["notes"]) + 1000
        last_ev = max((e["t"] for e in events), default=0)
        end = max(end, last_ev + 1)
        out.append({"name": chart["meta"]["id"], "chart": chart, "events": events, "endTime": end,
                    "python": run_python(chart, events, end)})
    return out


# ----------------------------------------------------------------------------------------- main
def dump(obj: Any) -> str:
    """Pretty for small files; one compact line per case for the (large) fuzz file."""
    cases = obj["cases"]
    if len(cases) <= 60:
        return json.dumps(obj, indent=1, ensure_ascii=False) + "\n"
    head = json.dumps({k: v for k, v in obj.items() if k != "cases"}, ensure_ascii=False)[:-1]
    body = ",\n".join(json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in cases)
    return head + ', "cases": [\n' + body + "\n]}\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--fuzz", type=int, default=150, help="number of fuzz cases")
    ap.add_argument("--seed", type=int, default=20261214)
    ap.add_argument("--check", action="store_true", help="fail if files on disk differ")
    args = ap.parse_args(argv)

    hand = build_handcrafted()
    for c in hand:  # also record what the Python engine does (informational for the TS test)
        c["python"] = run_python(c["chart"], c["events"], c["endTime"])
    files = {
        GOLDEN / "handcrafted.json": {"protocol": PROTOCOL, "cases": hand},
        GOLDEN / "fuzz.json": {"protocol": PROTOCOL, "seed": args.seed,
                               "cases": build_fuzz(args.fuzz, args.seed)},
    }
    if args.check:
        stale = [p for p, d in files.items() if not p.exists() or p.read_text("utf-8") != dump(d)]
        for p in stale:
            print(f"stale: {p.relative_to(ROOT)} (run scripts/golden_gen.py)")
        return 1 if stale else 0
    GOLDEN.mkdir(parents=True, exist_ok=True)
    for p, d in files.items():
        p.write_text(dump(d), encoding="utf-8")
        print(f"wrote {p.relative_to(ROOT)} ({len(d['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
