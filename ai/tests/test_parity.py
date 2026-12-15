"""Web ↔ Python pixel parity (SPEC §5 / §5.1).

Renders every scene in ``scripts/parity/scenes.json`` with the web ``PlayfieldRenderer``
(``game/src/render``, run headlessly in Node via node-canvas + esbuild) and with
``beatpilot.render.render_frame``, then compares them pixel by pixel:

* full 480×720 frame with HUD/effects off,
* note area (y < 640, x ∈ [80, 400)) with HUD/effects on,
* devicePixelRatio 2 output downsampled 2×2 (hand-made scenes).

Skips when Node or the harness dependencies are missing. Set them up with::

    cd scripts/parity && npm install
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PARITY = ROOT / "scripts" / "parity"


def _tooling_missing() -> str | None:
    if shutil.which("node") is None:
        return "node not found on PATH"
    for pkg in ("canvas", "esbuild"):
        if not (PARITY / "node_modules" / pkg).is_dir():
            return f"scripts/parity/node_modules/{pkg} missing (run `npm install` there)"
    if not (PARITY / "render_web.mjs").is_file():
        return "scripts/parity/render_web.mjs missing"
    if not (ROOT / "game" / "src" / "render" / "index.ts").is_file():
        return "web renderer sources not found"
    return None


@pytest.fixture(scope="module")
def parity_report(tmp_path_factory: pytest.TempPathFactory) -> dict:
    reason = _tooling_missing()
    if reason:
        pytest.skip(f"parity tooling unavailable: {reason}")
    pytest.importorskip("cv2", reason="opencv needed to read the PNGs")
    if not (PARITY / "scenes.json").is_file():
        subprocess.run([sys.executable, str(PARITY / "make_scenes.py")], check=True, timeout=60)
    out = tmp_path_factory.mktemp("parity")
    proc = subprocess.run(
        ["node", str(PARITY / "render_web.mjs"), "--out", str(out)],
        cwd=PARITY,
        capture_output=True,
        text=True,
        timeout=300,
    )
    if proc.returncode != 0:
        err = proc.stderr.strip()
        if "canvas" in err and ("Cannot find" in err or "invalid ELF" in err or ".node" in err):
            pytest.skip(f"node-canvas not loadable: {err.splitlines()[-1]}")
        pytest.fail(f"web renderer failed:\n{proc.stdout}\n{err}")
    sys.path.insert(0, str(PARITY))
    try:
        import compare  # type: ignore[import-not-found]
    finally:
        sys.path.remove(str(PARITY))
    return compare.compare(PARITY / "scenes.json", out, write_diffs=True)


def test_web_and_python_playfields_are_pixel_identical(parity_report: dict) -> None:
    assert parity_report["scenes"] >= 20
    details = [
        (r["scene"], r["spec"]["count"], r["note"]["count"], r["spec"]["first"][:2])
        for r in parity_report["results"]
        if r["scene"] in parity_report["failing"]
    ]
    assert not parity_report["failing"], f"pixel mismatches (scene, spec, note, sample): {details}"


def test_hidpi_output_downsamples_exactly(parity_report: dict) -> None:
    rows = [r for r in parity_report["results"] if "dpr2" in r and not r["informational"]]
    assert rows, "no dpr2 renders produced"
    for r in rows:
        assert r["dpr2"]["uniform_2x2"], f"{r['scene']}: dpr2 pixels not 2x2-uniform"
        assert r["dpr2"]["count"] == 0, f"{r['scene']}: dpr2 differs from Python frame"
