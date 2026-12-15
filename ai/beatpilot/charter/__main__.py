"""CLI: ``python -m beatpilot.charter input.wav -o out.json --level 6``."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from ..chart import save_chart
from .core import CharterConfig, auto_chart


def build_parser() -> argparse.ArgumentParser:
    """Argument parser for the auto-charter CLI."""
    p = argparse.ArgumentParser(
        prog="python -m beatpilot.charter",
        description="Auto-chart a WAV file into a BeatPilot chart (SPEC §2).",
    )
    p.add_argument("input", type=Path, help="input WAV file")
    p.add_argument(
        "-o", "--output", type=Path, default=None, help="output chart JSON (default: <input>.json)"
    )
    p.add_argument("--level", type=int, default=6, help="difficulty 1..10 (default 6)")
    p.add_argument(
        "--source",
        choices=("auto", "melodic", "full"),
        default="auto",
        help="onset source: pitched (HPSS) onsets, all onsets, or auto (default)",
    )
    p.add_argument("--bpm", type=float, default=None, help="tempo hint (skips octave guessing)")
    p.add_argument("--no-quantize", action="store_true", help="keep raw onset times (no beat grid)")
    p.add_argument(
        "--id", dest="chart_id", default=None, help="chart id (default: slug of file name)"
    )
    p.add_argument("--title", default=None, help="chart title")
    p.add_argument("--artist", default="Unknown", help="artist name")
    return p


def main(argv: list[str] | None = None) -> int:
    """Entry point; returns a process exit code."""
    args = build_parser().parse_args(argv)
    if not args.input.is_file():
        print(f"error: {args.input} not found", file=sys.stderr)
        return 2
    cfg = CharterConfig(
        level=args.level, source=args.source, quantize=not args.no_quantize, bpm_hint=args.bpm
    )
    meta: dict[str, str] = {"artist": args.artist}
    if args.chart_id:
        meta["chart_id"] = args.chart_id
    if args.title:
        meta["title"] = args.title
    chart = auto_chart(args.input, level=args.level, config=cfg, **meta)
    out = args.output or args.input.with_suffix(".json")
    save_chart(chart, out)
    holds = sum(1 for n in chart.notes if n.type == "hold")
    print(
        f"{out}: {len(chart.notes)} notes ({holds} holds), bpm={chart.meta['bpm']}, "
        f"offset={chart.meta['offsetMs']}ms, level={chart.meta['level']}"
    )
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
