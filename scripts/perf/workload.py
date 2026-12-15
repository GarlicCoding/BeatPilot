"""Deterministic synthetic workload — line-by-line mirror of ``scripts/perf/workload.ts``.

For the same ``(n, seed)`` both produce the identical chart and perfect replay, so the TS and Python
benches judge exactly the same input (``judge_bench.py`` cross-checks the final scores against
``results/ts.json``).

Constant density (~8 notes/s, 20 % holds): a bigger chart is a LONGER song, not a denser one, so
the number of events per frame stays constant and any per-call growth is purely algorithmic.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT / "ai") not in sys.path:
    sys.path.insert(0, str(ROOT / "ai"))

from beatpilot.chart import Chart, Note  # noqa: E402

_M32 = 0xFFFFFFFF


def _imul(a: int, b: int) -> int:
    """``Math.imul`` on uint32 operands, result as uint32."""
    return (a * b) & _M32


def mulberry32(seed: int) -> Callable[[], float]:
    """Exact port of the JS mulberry32 PRNG (all arithmetic mod 2**32)."""
    a = seed & _M32

    def rnd() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & _M32
        t = a
        t = _imul(t ^ (t >> 15), t | 1)
        t ^= (t + _imul(t ^ (t >> 7), t | 61)) & _M32
        return ((t ^ (t >> 14)) & _M32) / 4294967296

    return rnd


def make_chart(n: int, seed: int = 1234) -> Chart:
    """Synthetic chart with ``n`` notes (mirror of ``makeChart``)."""
    rnd = mulberry32(seed)
    free = [0, 0, 0, 0]
    notes: list[Note] = []
    t = 1000
    for _ in range(n):
        t += 60 + int(rnd() * 130)
        start = int(rnd() * 4)
        lane = -1
        for i in range(4):
            cand = (start + i) % 4
            if t > free[cand]:
                lane = cand
                break
        if lane < 0:
            lane = free.index(min(free))
            t = free[lane] + 1
        is_hold = rnd() < 0.2
        dur = 100 + int(rnd() * 400) if is_hold else 0
        notes.append(Note(t, lane, "hold", dur) if is_hold else Note(t, lane, "tap", 0))
        free[lane] = t + dur + 60
    meta: dict[str, Any] = {
        "id": f"perf-{n}",
        "title": f"perf {n}",
        "artist": "bench",
        "bpm": 120,
        "offsetMs": 0,
        "level": 1,
        "lengthMs": t + 1000,
        "audio": {"type": "synth", "seed": seed, "style": "bench"},
    }
    return Chart(meta=meta, notes=notes)


def perfect_replay(chart: Chart) -> list[tuple[float, int, bool]]:
    """Press on ``t``; taps released 30 ms later, holds at ``t + dur``. ``(t, lane, down)``."""
    evs: list[tuple[float, int, bool]] = []
    for n in chart.notes:
        evs.append((n.t, n.lane, True))
        evs.append((n.t + n.dur if n.is_hold else n.t + 30, n.lane, False))
    evs.sort(key=lambda e: (e[0], e[2], e[1]))  # release before press on equal time
    return evs


def chart_end(chart: Chart) -> int:
    return max((n.t + (n.dur if n.is_hold else 0) for n in chart.notes), default=0)


def fingerprint(chart: Chart) -> int:
    """Order-sensitive 32-bit fingerprint of the notes (mirror of ``fingerprint()`` in the TS)."""
    h = 2166136261
    for n in chart.notes:
        h = (h * 31 + n.t * 4 + n.lane + (n.dur if n.is_hold else 0) * 131) & _M32
    return h


def noisy_replay(chart: Chart, seed: int = 99) -> list[tuple[float, int, bool]]:
    """Mirror of ``noisyReplay``: every edge shifted by [-150, 150) ms (correctness check only)."""
    rnd = mulberry32(seed)
    evs: list[tuple[float, int, bool]] = []
    for n in chart.notes:
        d = int(rnd() * 300) - 150
        r = int(rnd() * 300) - 150
        end = n.t + n.dur if n.is_hold else n.t + 30
        down = n.t + d
        evs.append((down, n.lane, True))
        evs.append((max(down + 1, end + r), n.lane, False))
    evs.sort(key=lambda e: (e[0], e[2], e[1]))
    return evs
