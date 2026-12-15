"""Compare web (node-canvas) PNGs against ai/beatpilot/render.py, pixel by pixel.

Usage::

    node scripts/parity/render_web.mjs              # writes scripts/parity/out/web/*.png
    python scripts/parity/compare.py                # writes out/report.json + out/diff/*.png

Checks per scene:
  * ``spec``  – web with hud/effects off vs Python, FULL 480x720 frame;
  * ``note``  – web with hud/effects on vs Python, note area y < 640, x in [80, 400);
  * ``dpr2``  – (hand-made scenes) web at devicePixelRatio 2: every 2x2 block uniform and equal
                to the Python pixel (i.e. HiDPI output downsamples exactly to the logical frame).
Exit code 1 if any non-informational scene mismatches.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "ai"))

from beatpilot import render as R  # noqa: E402

NOTE_AREA = (slice(0, 640), slice(80, 400))  # rows, cols


def python_frame(scene: dict[str, Any]) -> np.ndarray:
    states = [
        SimpleNamespace(
            note=SimpleNamespace(t=n["t"], lane=n["lane"], type=n["type"], dur=n["dur"]),
            head=n["head"], tail=n["tail"], holding=n["holding"],
        )
        for n in scene["notes"]
    ]
    return R.render_frame(states, scene["now"], scene["speed"], scene["pressed"])


@dataclass
class Mismatch:
    count: int
    first: list[dict[str, Any]]
    bbox: tuple[int, int, int, int] | None  # x0, y0, x1, y1 (exclusive)


def diff(web: np.ndarray, py: np.ndarray, x_off: int = 0, y_off: int = 0,
         sample: int = 8) -> Mismatch:
    mask = np.any(web != py, axis=2)
    ys, xs = np.nonzero(mask)
    first = []
    for y, x in list(zip(ys, xs, strict=False))[:sample]:
        first.append({
            "x": int(x) + x_off, "y": int(y) + y_off,
            "web_rgb": "#{:02x}{:02x}{:02x}".format(*tuple(int(v) for v in web[y, x][::-1])),
            "py_rgb": "#{:02x}{:02x}{:02x}".format(*tuple(int(v) for v in py[y, x][::-1])),
        })
    bbox = None
    if len(xs):
        bbox = (int(xs.min()) + x_off, int(ys.min()) + y_off,
                int(xs.max()) + 1 + x_off, int(ys.max()) + 1 + y_off)
    return Mismatch(int(mask.sum()), first, bbox)


def write_diff_image(path: Path, web: np.ndarray, py: np.ndarray) -> None:
    mask = np.any(web != py, axis=2)
    d = (py // 3).copy()
    d[mask] = (0, 0, 255)
    sep = np.full((web.shape[0], 4, 3), 255, np.uint8)
    path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(path), np.hstack([web, sep, py, sep, d]))


def load(path: Path) -> np.ndarray:
    img = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if img is None:
        raise FileNotFoundError(path)
    return img


def compare(scenes_path: Path, out_dir: Path, write_diffs: bool = True,
            web_dir: Path | None = None) -> dict[str, Any]:
    web_dir = web_dir or out_dir / "web"
    scenes = json.loads(scenes_path.read_text())["scenes"]
    results = []
    for sc in scenes:
        name = sc["name"]
        py = python_frame(sc)
        row: dict[str, Any] = {"scene": name, "informational": sc.get("informational", False),
                               "why": sc.get("why", "")}

        spec = load(web_dir / f"{name}__spec.png")
        m = diff(spec, py)
        row["spec"] = m.__dict__
        if m.count and write_diffs:
            write_diff_image(out_dir / "diff" / f"{name}__spec.png", spec, py)

        full = load(web_dir / f"{name}__full.png")
        m = diff(full[NOTE_AREA], py[NOTE_AREA], x_off=80)
        row["note"] = m.__dict__
        if m.count and write_diffs:
            write_diff_image(out_dir / "diff" / f"{name}__note.png", full, py)

        p2 = web_dir / f"{name}__dpr2.png"
        if p2.exists():
            hi = load(p2)
            blocks = hi.reshape(720, 2, 480, 2, 3)
            uniform = bool(np.all(blocks == blocks[:, :1, :, :1, :]))
            m = diff(hi[::2, ::2], py)
            row["dpr2"] = {"uniform_2x2": uniform, **m.__dict__}
        results.append(row)

    def bad(r: dict[str, Any]) -> bool:
        return (r["spec"]["count"] > 0 or r["note"]["count"] > 0
                or ("dpr2" in r and (r["dpr2"]["count"] > 0 or not r["dpr2"]["uniform_2x2"])))

    failing = [r["scene"] for r in results if bad(r) and not r["informational"]]
    info = [r["scene"] for r in results if bad(r) and r["informational"]]
    report = {
        "scenes": len(results),
        "pixels_compared": len(results) * (480 * 720 + 640 * 320),
        "failing": failing,
        "informational_mismatches": info,
        "results": results,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "report.json").write_text(json.dumps(report, indent=1) + "\n")
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--scenes", type=Path, default=HERE / "scenes.json")
    ap.add_argument("--out", type=Path, default=HERE / "out")
    a = ap.parse_args()
    rep = compare(a.scenes, a.out)
    n_dpr = sum(1 for r in rep["results"] if "dpr2" in r)
    print(f"scenes: {rep['scenes']}  (spec full-frame + note-area checks; dpr2 on {n_dpr})")
    for r in rep["results"]:
        counts = [r["spec"]["count"], r["note"]["count"]]
        if "dpr2" in r:
            counts.append(r["dpr2"]["count"] + (0 if r["dpr2"]["uniform_2x2"] else 1))
        if any(counts):
            tag = "INFO" if r["informational"] else "FAIL"
            print(f"  {tag} {r['scene']}: spec={counts[0]} note={counts[1]}"
                  + (f" dpr2={counts[2]}" if len(counts) > 2 else "")
                  + f"  first={r['spec']['first'][:1] or r['note']['first'][:1]}")
    print(f"failing: {len(rep['failing'])}  informational mismatches: "
          f"{len(rep['informational_mismatches'])}")
    return 1 if rep["failing"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
