"""Fixed-timestep simulator for BeatPilot (module P2).

The simulator wraps :class:`beatpilot.judge.JudgeEngine` and advances it in discrete frames, exactly
like a game loop running at ``fps`` frames per second: frame ``k`` happens at song time
``now = k * 1000 / fps``.

Each call to :meth:`Simulator.step` receives the *desired* key-down state for every lane. Changes
relative to the previous frame (press / release edges) become input events. Those events are
optionally delayed by ``input_latency_ms`` (modelling reaction time or hardware latency) and
perturbed by Gaussian timing jitter (``jitter_ms`` standard deviation, reproducible via ``seed``).
Every event that is due by the current frame is fed to the judge at its *own* timestamp, then the
judge is advanced to ``now`` (auto-misses, automatic hold-tail completions).

All input events actually delivered to the judge are recorded and can be exported in the SPEC §7
replay format via :meth:`Simulator.replay`. :func:`run_replay` feeds a replay back into a fresh
judge using the exact (not frame-quantized) event times, so ``run_replay(chart, sim.replay())``
reproduces the simulator's score.
"""

from __future__ import annotations

import heapq
import random
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .chart import Chart
from .judge import JudgeEngine

__all__ = [
    "InputEvent",
    "StepResult",
    "Simulator",
    "run_replay",
    "chart_end_ms",
    "PLAYFIELD_HEIGHT_PX",
    "END_PADDING_MS",
]

#: Height of the logical playfield in pixels (SPEC §5). Notes are visible for ``720 / speed`` ms.
PLAYFIELD_HEIGHT_PX: int = 720
#: The simulation is "done" this many ms after the end of the last note (once the judge finished).
END_PADDING_MS: int = 500
#: Event timestamps are rounded to this many decimals so replay JSON round-trips exactly.
_TIME_DECIMALS: int = 3


@dataclass(frozen=True, order=True)
class InputEvent:
    """A key press (``down=True``) or release (``down=False``) in ``lane`` at time ``t`` (ms)."""

    t: float
    lane: int
    down: bool

    def to_dict(self) -> dict[str, Any]:
        """Return the SPEC §7 replay-event representation."""
        return {"t": self.t, "lane": self.lane, "down": self.down}


@dataclass
class StepResult:
    """Outcome of one simulator frame.

    Attributes:
        now: Song time of this frame in ms.
        events: Judgment events produced during this frame (``beatpilot.judge.JudgmentEvent``).
        done: ``True`` once the chart is fully judged and ``now`` is past the last note + 500 ms.
        inputs: Input events delivered to the judge during this frame.
    """

    now: float
    events: list[Any]
    done: bool
    inputs: list[InputEvent] = field(default_factory=list)


def chart_end_ms(chart: Chart) -> int:
    """Return the time (ms) at which the last note (including hold tails) ends; 0 for no notes."""
    end = 0
    for note in chart.notes:
        end = max(end, int(note.t) + int(getattr(note, "dur", 0) or 0))
    return end


def _chart_id(chart: Chart) -> str:
    meta = getattr(chart, "meta", None) or {}
    return str(meta.get("id", "")) if isinstance(meta, Mapping) else ""


class Simulator:
    """Frame-stepped BeatPilot game simulation.

    Args:
        chart: The chart to play.
        speed: Scroll speed in px/ms (SPEC §5 default 0.6); determines the visible time window.
        fps: Frames per second of the fixed timestep.
        input_latency_ms: Constant delay added to every input edge before it reaches the judge.
        jitter_ms: Standard deviation (ms) of Gaussian timing noise added to every input edge.
        seed: Seed for the jitter RNG (reproducible runs).
        lanes: Number of lanes (default 4).

    Example:
        >>> sim = Simulator(chart)                      # doctest: +SKIP
        >>> while not sim.step([False] * 4).done: ...   # doctest: +SKIP
        >>> sim.score.accuracy                          # doctest: +SKIP
    """

    def __init__(
        self,
        chart: Chart,
        speed: float = 0.6,
        fps: float = 60,
        input_latency_ms: float = 0,
        jitter_ms: float = 0.0,
        seed: int | None = None,
        lanes: int = 4,
    ) -> None:
        if fps <= 0:
            raise ValueError("fps must be positive")
        if speed <= 0:
            raise ValueError("speed must be positive")
        if input_latency_ms < 0:
            raise ValueError("input_latency_ms must be >= 0")
        if jitter_ms < 0:
            raise ValueError("jitter_ms must be >= 0")
        self.chart: Chart = chart
        self.speed: float = float(speed)
        self.fps: float = float(fps)
        self.input_latency_ms: float = float(input_latency_ms)
        self.jitter_ms: float = float(jitter_ms)
        self.seed: int | None = seed
        self.lanes: int = int(lanes)
        self.end_ms: int = chart_end_ms(chart)
        self.reset()

    # ------------------------------------------------------------------ lifecycle
    def reset(self) -> None:
        """Restart the simulation from frame 0 with a fresh judge (and re-seeded jitter RNG)."""
        self.engine: JudgeEngine = JudgeEngine(self.chart)
        self.frame: int = 0
        self.now: float = 0.0
        self._rng = random.Random(self.seed)
        self._desired: list[bool] = [False] * self.lanes
        # Logical key state as seen by the judge (after latency).
        self.pressed: list[bool] = [False] * self.lanes
        self._pending: list[tuple[float, int, int, bool]] = []
        self._seq: int = 0
        self._last_sched: list[float] = [float("-inf")] * self.lanes
        self._inputs: list[InputEvent] = []
        self._done: bool = False
        self._init_visibility()

    # ------------------------------------------------------------------ properties
    @property
    def frame_ms(self) -> float:
        """Duration of one frame in ms."""
        return 1000.0 / self.fps

    @property
    def window_ms(self) -> float:
        """Visible look-ahead window in ms (playfield height / speed)."""
        return PLAYFIELD_HEIGHT_PX / self.speed

    @property
    def score(self) -> Any:
        """Current ``ScoreState`` of the underlying judge."""
        return self.engine.score

    @property
    def notes(self) -> list[Any]:
        """All runtime ``NoteState`` objects of the underlying judge."""
        return list(self.engine.notes)

    @property
    def done(self) -> bool:
        """Whether the last :meth:`step` reported completion."""
        return self._done

    # ------------------------------------------------------------------ stepping
    def _schedule(self, lane: int, down: bool) -> None:
        delay = self.input_latency_ms
        if self.jitter_ms > 0:
            delay += self._rng.gauss(0.0, self.jitter_ms)
        # Never in the past (already-simulated time) and keep per-lane order (press before release).
        t = max(self.now + delay, self.now, self._last_sched[lane])
        t = round(t, _TIME_DECIMALS)
        self._last_sched[lane] = t
        heapq.heappush(self._pending, (t, self._seq, lane, down))
        self._seq += 1

    def step(self, actions: Sequence[bool]) -> StepResult:
        """Advance one frame.

        Args:
            actions: Desired key-down state per lane for this frame. Edges relative to the previous
                frame become press/release input events at this frame's time (+ latency/jitter).

        Returns:
            A :class:`StepResult` with this frame's time, judgment events and done flag.
        """
        if len(actions) != self.lanes:
            raise ValueError(f"expected {self.lanes} actions, got {len(actions)}")
        self.now = self.frame * 1000.0 / self.fps
        for lane, want in enumerate(actions):
            want = bool(want)
            if want != self._desired[lane]:
                self._desired[lane] = want
                self._schedule(lane, want)

        events: list[Any] = []
        delivered: list[InputEvent] = []
        while self._pending and self._pending[0][0] <= self.now:
            t, _, lane, down = heapq.heappop(self._pending)
            # JudgeEngine.input() itself advances time to ``t`` first (auto-misses due by then).
            events.extend(self.engine.input(t, lane, down))
            self.pressed[lane] = down
            ev = InputEvent(t=t, lane=lane, down=down)
            self._inputs.append(ev)
            delivered.append(ev)
        events.extend(self.engine.update(self.now))

        self._done = bool(self.engine.finished()) and self.now >= self.end_ms + END_PADDING_MS
        self.frame += 1
        return StepResult(now=self.now, events=events, done=self._done, inputs=delivered)

    # ------------------------------------------------------------------ observation helpers
    def _init_visibility(self) -> None:
        """Build the per-lane note order used by :meth:`visible_notes` for the current engine.

        Each lane lists its note indices sorted by ``t`` (stable, i.e. exactly the judge's own
        per-lane order), with a cursor at the first note whose head is still unjudged. The judge
        only ever judges a lane's earliest unjudged head (hit or auto-miss), so judged heads always
        form a prefix of that order and the cursor only moves forward.
        """
        engine = self.engine
        notes = engine.notes
        lanes = max([engine.lanes] + [ns.note.lane + 1 for ns in notes])
        order: list[list[int]] = [[] for _ in range(lanes)]
        for ns in notes:
            order[ns.note.lane].append(ns.index)
        for lst in order:
            lst.sort(key=lambda i: notes[i].note.t)
        self._vis_engine: JudgeEngine = engine
        self._vis_order: list[list[int]] = order
        self._vis_cursor: list[int] = [0] * lanes

    def visible_notes(self, window_ms: float | None = None) -> list[Any]:
        """Return ``NoteState`` objects that are unjudged or currently held and on screen.

        A note is included when its head is not judged yet or it is an active hold, and its hit
        time is within ``window_ms`` (default ``720 / speed``) ahead of the current time. Notes are
        returned in chart order (``NoteState.index``).

        Cost is O(visible) per call (amortised): per lane a cursor skips judged heads once, then
        the walk stops at the first note beyond the horizon; held notes come from the judge's
        active holds. The result is identical to filtering every note (PERF finding P2).
        """
        window = self.window_ms if window_ms is None else float(window_ms)
        horizon = self.now + window
        engine = self.engine
        if engine is not self._vis_engine:  # engine swapped from outside: rebuild the index
            self._init_visibility()
        notes = engine.notes
        out: list[Any] = []
        for lane, lst in enumerate(self._vis_order):
            c = self._vis_cursor[lane]
            n = len(lst)
            while c < n and notes[lst[c]].head is not None:
                c += 1
            self._vis_cursor[lane] = c
            while c < n:
                ns = notes[lst[c]]
                if not ns.note.t <= horizon:
                    break
                out.append(ns)
                c += 1
        for lane in range(engine.lanes):
            held = engine.active_hold(lane)
            if held is not None and held.holding and held.note.t <= horizon:
                out.append(held)
        if len(out) > 1:
            out.sort(key=lambda ns: ns.index)
        return out

    def replay(self, chart_id: str | None = None, player: str = "rl") -> dict[str, Any]:
        """Return the delivered input events as a SPEC §7 replay dict."""
        return {
            "chartId": _chart_id(self.chart) if chart_id is None else chart_id,
            "player": player,
            "events": [e.to_dict() for e in self._inputs],
        }

    def run(self, policy: Any, max_frames: int | None = None) -> Any:
        """Step with ``policy(sim) -> list[bool]`` each frame until done; return the score."""
        limit = (
            max_frames
            if max_frames is not None
            else int((self.end_ms + END_PADDING_MS + 2000) * self.fps / 1000.0) + 2
        )
        for _ in range(limit):
            if self.step(list(policy(self))).done:
                break
        return self.score


def run_replay(chart: Chart, replay: Mapping[str, Any]) -> Any:
    """Feed a SPEC §7 replay into a fresh judge using exact event times; return the final score.

    Events are processed in time order (stable for equal times); ``JudgeEngine.input`` advances the
    judge to each event time itself. At the end the judge is advanced past the last note + 500 ms.

    Judgment counts, accuracy and score always match the :class:`Simulator` run that produced the
    replay. ``max_combo`` can differ only in the rare case where an auto-miss and a hit in another
    lane fall into the same instant here but into different simulator frames.
    """
    engine = JudgeEngine(chart)
    raw = list(replay.get("events", []))
    events = sorted(
        (InputEvent(t=float(e["t"]), lane=int(e["lane"]), down=bool(e["down"])) for e in raw),
        key=lambda e: e.t,
    )
    last_t = 0.0
    for ev in events:
        engine.input(ev.t, ev.lane, ev.down)
        last_t = ev.t
    engine.update(max(last_t, float(chart_end_ms(chart) + END_PADDING_MS)))
    return engine.score
