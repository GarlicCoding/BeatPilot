#!/usr/bin/env python3
"""Python judge benchmark: per-lane-cursor ``beatpilot.judge.JudgeEngine`` vs the naive O(n)-scan
baseline (``naive_judge.py``) on the same synthetic 1k / 10k / 100k-note charts as the TS bench.

Modes (identical to ``judge_bench.ts``):
  * replay     – feed the perfect replay; every ``input()`` first runs ``update(t)``;
  * fps60/240  – game loop: per frame deliver due inputs, then ``update(now)`` (timed separately).

Every run has a wall-time budget; when it is hit the run is stopped and per-call costs come from the
sampled prefix (the per-call cost of both engines does not depend on the position in the song,
because the workload has constant density). Total runtime is about 60-90 s on 2 cores.

Correctness: a full *noisy* replay (edges shifted by ±150 ms → mixed judgments, ghost taps, misses)
must give identical ScoreState for both engines (n ≤ 10k), and the chart fingerprint / final scores
are cross-checked against ``results/ts.json`` (TS engine) when that file exists.

Usage: ``python3 scripts/perf/judge_bench.py [--quick] [--budget SECONDS]``
Writes ``scripts/perf/results/py.json`` and prints markdown tables.
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import platform
import sys
import time
import tracemalloc
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from naive_judge import NaiveJudge  # noqa: E402
from workload import chart_end, fingerprint, make_chart, noisy_replay, perfect_replay  # noqa: E402

from beatpilot.chart import Chart  # noqa: E402
from beatpilot.judge import JudgeEngine, ScoreState  # noqa: E402

Event = tuple[float, int, bool]


class Engine(Protocol):
    def input(self, t: float, lane: int, down: bool) -> list[Any]: ...
    def update(self, now: float) -> list[Any]: ...
    @property
    def score(self) -> ScoreState: ...


ENGINES: dict[str, Callable[[Chart], Engine]] = {
    "cursor": JudgeEngine,
    "naive": NaiveJudge,
}
FPS = (60, 240)
clock = time.perf_counter_ns
cpu = time.process_time_ns


def score_dict(s: ScoreState | None) -> dict[str, Any] | None:
    if s is None:
        return None
    return {
        "score": s.score,
        "accuracy": s.accuracy,
        "maxCombo": s.max_combo,
        "counts": dict(s.counts),
        "combo": s.combo,
        "judged": s.judged,
        "total": s.total,
    }


def timer_overhead() -> float:
    best = float("inf")
    for _ in range(5):
        acc = 0
        for _ in range(20_000):
            a = clock()
            acc += clock() - a
        best = min(best, acc / 20_000)
    return best


def heap_bytes(f: Callable[[Chart], Engine], chart: Chart) -> int:
    gc.collect()
    tracemalloc.start()
    eng = f(chart)
    cur, _ = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    del eng
    return cur


def replay(
    f: Callable[[Chart], Engine], chart: Chart, evs: list[Event], budget_ns: float
) -> dict[str, Any]:
    eng = f(chart)
    inp = eng.input
    gc.disable()
    c0, t0 = cpu(), clock()
    i = 0
    judgments = 0
    n = len(evs)
    while i < n:
        t, lane, down = evs[i]
        judgments += len(inp(t, lane, down))
        i += 1
        if (i & 63) == 0 and clock() - t0 > budget_ns:
            break
    complete = i == n
    if complete:
        judgments += len(eng.update(chart_end(chart) + 1000))
    dt, dc = clock() - t0, cpu() - c0
    gc.enable()
    return {
        "nsPerInput": dt / i,
        "cpuNsPerInput": dc / i,
        "nsPerEvent": dt / (i + judgments),
        "judgments": judgments,
        "complete": complete,
        "done": i,
        "score": score_dict(eng.score) if complete else None,
    }


def frame_loop(
    f: Callable[[Chart], Engine],
    chart: Chart,
    evs: list[Event],
    fps: int,
    budget_ns: float,
    ovh: float,
) -> dict[str, Any]:
    eng = f(chart)
    inp, upd = eng.input, eng.update
    end = chart_end(chart) + 500
    total = -(-end * fps // 1000) + 1
    nxt = 0
    n = len(evs)
    upd_ns = 0.0
    gc.disable()
    c0, t0 = cpu(), clock()
    k = 0
    while k < total:
        now = k * 1000 / fps
        while nxt < n and evs[nxt][0] <= now:
            t, lane, down = evs[nxt]
            inp(t, lane, down)
            nxt += 1
        u0 = clock()
        upd(now)
        u1 = clock()
        upd_ns += u1 - u0 - ovh
        k += 1
        if (k & 255) == 0 and u1 - t0 > budget_ns:
            break
    dt, dc = clock() - t0, cpu() - c0
    gc.enable()
    complete = k == total
    return {
        "frames": k,
        "totalFrames": total,
        "complete": complete,
        "nsPerFrame": dt / k,
        "cpuNsPerFrame": dc / k,
        "nsPerUpdate": upd_ns / k,
        "projectedRunMs": dt / k * total / 1e6,
        "score": score_dict(eng.score) if complete else None,
    }


def full_score(f: Callable[[Chart], Engine], chart: Chart, evs: list[Event]) -> dict[str, Any]:
    eng = f(chart)
    for t, lane, down in evs:
        eng.input(t, lane, down)
    eng.update(chart_end(chart) + 1000)
    d = score_dict(eng.score)
    assert d is not None
    return d


def same(a: dict[str, Any] | None, b: dict[str, Any] | None) -> str:
    if a is None or b is None:
        return "n/a (naive sampled)"
    keys = ("score", "maxCombo", "counts")
    ok = all(a[k] == b[k] for k in keys) and abs(a["accuracy"] - b["accuracy"]) < 1e-9
    return "identical" if ok else f"MISMATCH {a} vs {b}"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--quick", action="store_true", help="1k / 10k only")
    ap.add_argument(
        "--budget",
        type=float,
        default=2.0,
        help="wall-time budget per cursor run in seconds (naive: 60%% of it, >= 3.5 s at 1k)",
    )
    a = ap.parse_args()
    sizes = (1_000, 10_000) if a.quick else (1_000, 10_000, 100_000)
    started = time.time()
    ovh = timer_overhead()

    ts_rows: dict[tuple[str, int], dict[str, Any]] = {}
    ts_fp: dict[int, int] = {}
    ts_path = HERE / "results" / "ts.json"
    if ts_path.exists():
        for r in json.loads(ts_path.read_text())["rows"]:
            ts_rows[(r["engine"], r["notes"])] = r
            if "fingerprint" in r:
                ts_fp[r["notes"]] = r["fingerprint"]

    rows: list[dict[str, Any]] = []
    checks: list[str] = []
    for n in sizes:
        chart = make_chart(n)
        evs = perfect_replay(chart)
        fp = fingerprint(chart)
        if n in ts_fp:
            checks.append(
                f"n={n}: chart fingerprint {fp:#010x} "
                + ("== TS" if ts_fp[n] == fp else f"!= TS {ts_fp[n]:#010x}")
            )
        if n <= 10_000:
            noisy = noisy_replay(chart)
            sc, sn = full_score(JudgeEngine, chart, noisy), full_score(NaiveJudge, chart, noisy)
            checks.append(
                f"n={n}: noisy replay cursor vs naive: {same(sc, sn)} "
                f"(counts {sc['counts']}, maxCombo {sc['maxCombo']})"
            )
            tsn = ts_rows.get(("naive", n), {}).get("noisy")
            if tsn:
                checks.append(f"n={n}: noisy replay Python vs TS engine: {same(sc, tsn['cursor'])}")
        for name, f in ENGINES.items():
            budget = a.budget * 1e9 * (0.6 if name == "naive" else 1.0)
            if name == "naive" and n <= 1_000:
                budget = max(budget, 3.5e9)  # let the 1k naive runs finish -> full score check
            row: dict[str, Any] = {
                "lang": "py",
                "engine": name,
                "notes": n,
                "fingerprint": fp,
                "inputs": len(evs),
                "heapBytes": heap_bytes(f, chart),
            }
            row["bytesPerNote"] = row["heapBytes"] / n
            row["replay"] = replay(f, chart, evs, budget)
            for fps in FPS:
                row[f"fps{fps}"] = frame_loop(f, chart, evs, fps, budget, ovh)
            rows.append(row)
            print(
                f"py {name} n={n}: input {row['replay']['nsPerInput']:.0f} ns, "
                f"update@240 {row['fps240']['nsPerUpdate']:.0f} ns, "
                f"frames {row['fps240']['frames']}/{row['fps240']['totalFrames']}",
                file=sys.stderr,
                flush=True,
            )
        cur, nv = rows[-2], rows[-1]
        for fps in FPS:
            nv[f"check{fps}"] = same(cur[f"fps{fps}"]["score"], nv[f"fps{fps}"]["score"])
        nv["checkReplay"] = same(cur["replay"]["score"], nv["replay"]["score"])
        tsc = ts_rows.get(("cursor", n))
        if tsc and cur["replay"]["score"]:
            checks.append(
                f"n={n}: perfect replay Python vs TS engine: "
                f"{same(cur['replay']['score'], tsc['replay']['score'])}"
            )

    meta = {
        "python": platform.python_version(),
        "impl": platform.python_implementation(),
        "cpus": os.cpu_count(),
        "machine": platform.machine(),
        "timerOverheadNs": ovh,
        "budgetS": a.budget,
        "loadavg": os.getloadavg(),
        "seconds": time.time() - started,
        "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "checks": checks,
    }
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / "py.json").write_text(json.dumps({"meta": meta, "rows": rows}, indent=1))

    la = " ".join(f"{x:.1f}" for x in meta["loadavg"])
    print(
        f"\nPython judge bench — {meta['impl']} {meta['python']}, {meta['cpus']} CPU, "
        f"timer overhead {ovh:.0f} ns, loadavg {la}, {meta['seconds']:.0f} s\n"
    )
    print(
        "| engine | notes | heap B/note | input() ns | update() ns @60 | update() ns @240 | "
        "frame ns @240 | frame CPU ns @240 | replay ns/event | full run @240 (ms) | score check |"
    )
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|")
    for r in rows:
        f60, f240, rp = r["fps60"], r["fps240"], r["replay"]
        pct = 100 * f240["frames"] / f240["totalFrames"]
        proj = (
            f"{f240['projectedRunMs']:.1f}"
            if f240["complete"]
            else f"~{f240['projectedRunMs']:.0f} (proj., {pct:.1f}% run)"
        )
        print(
            f"| {r['engine']} | {r['notes']} | {r['bytesPerNote']:.0f} | {rp['nsPerInput']:.0f} | "
            f"{f60['nsPerUpdate']:.0f} | {f240['nsPerUpdate']:.0f} | {f240['nsPerFrame']:.0f} | "
            f"{f240['cpuNsPerFrame']:.0f} | {rp['nsPerEvent']:.0f} | {proj} | "
            f"{r.get('check240', '-')} |"
        )
    print("\nChecks:")
    for c in checks:
        print(f"- {c}")
    bad = [c for c in checks if "MISMATCH" in c or "!=" in c]
    bad += [
        f"{r['notes']} {k}"
        for r in rows
        for k in ("check60", "check240", "checkReplay")
        if "MISMATCH" in str(r.get(k, ""))
    ]
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
