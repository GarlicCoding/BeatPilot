# Personal records & timing analysis (`game/src/records/`)

Self-contained module: per-chart personal bests (human and AI kept apart), timing statistics from
judgment deltas with an input-offset suggestion, and two small DOM widgets. No dependency on the UI
or app modules; text is localized through `game/src/i18n` (`records.*` keys).

```ts
import {
  RecordStore, TimingCollector, analyzeTiming, suggestedOffsetMs,
  mountTimingChart, mountBestBadge,
} from './records';
```

| File | Contents |
|---|---|
| `store.ts` | `RecordStore`, schema v2 + v1 migration, `migrateRecords`, `sanitizeRecord`, `mergeRecords`, `rankForAccuracy` |
| `timing.ts` | `deltasFromEvents`, `deltasFromNotes`, `TimingCollector`, `analyzeTiming`, `suggestedOffsetMs`, `timingHistogram` |
| `widgets.ts` | `mountTimingChart(root, deltas, opts?)`, `mountBestBadge(root, record, opts?)`, `describeTiming`, `describeOffsetHint` |
| `records.test.ts` | 35 tests (store, persistence failure modes, migration, caps, timing maths, widgets, locale) |

## RecordStore

```ts
const records = new RecordStore();            // localStorage 'beatpilot.records', memory fallback
records.get(chartId)                          // human best: ChartRecord | null
records.get(chartId, 'autoplay')              // one AI player's best
records.getBestAi(chartId)                    // best of all non-human players (+ .player)
records.submitResult(chartId, player, score, rank, fullCombo)
  // → { isNewBest, previousBest, record, improved: { score, accuracy, maxCombo, firstFullCombo } }
records.list(player?) / summary(player?) / players()
records.remove(chartId, player?) / clear(player?)
records.exportJson() / importJson(json, merge = true)
records.subscribe(fn) // → unsubscribe; fires after submit/remove/clear/import
records.persistent    // false = memory only (no storage, storage error, or newer-schema data)
```

Behaviour worth knowing:

- **Human vs AI**: the bucket is the `player` string. `'human'` is the player; every other id
  (`autoplay`, `vision`, `rl`, ...) is an AI bucket, so autoplay never overwrites a personal best.
- **isNewBest** is true on the first play and when the score is *strictly* higher. `bestAccuracy`,
  `maxCombo` and `fullCombo` are tracked independently (an FC on a lower-score run still counts).
  `bestRank` / `bestCounts` belong to the best-score play.
- **Storage robustness**: every access is in try/catch. Throwing or missing storage → memory only.
  Quota errors → oldest records are evicted and the write retried. Corrupt JSON → start fresh.
  A blob with a *newer* `version` is never overwritten (store runs read-only-in-memory).
- **Schema**: `{ version: 2, players: { [player]: { [chartId]: ChartRecord } } }`. v1
  (`{ version: 1, records: { id: { score, accuracy, rank, fc, maxCombo, plays, last } } }`) is
  migrated on load and rewritten as v2. Bump `RECORDS_SCHEMA_VERSION` + add a `migrateVn` step for
  future changes.
- **Size caps**: `maxChartsPerPlayer` (default 500) and `maxBytes` (default 200 000 chars); least
  recently played records go first, the record just submitted is never evicted.
- Constructor options for tests: `{ storage: RecordStorage | null, key, now, maxChartsPerPlayer, maxBytes }`.

## Timing analysis

`JudgmentEvent.delta = pressTime - note.t` (negative = early; null for auto-miss and tails).
Input timestamps are already corrected by `Settings.offsetMs`, so deltas are *residual* errors.

```ts
const stats = analyzeTiming(deltas);  // { count, mean, median, std, min, max,
                                      //   earlyPct, onTimePct, latePct,
                                      //   suggestedOffsetAdjustMs, reliable }
const newOffset = suggestedOffsetMs(settings.offsetMs, stats); // clamped to ±300
```

- early / on time / late split uses `toleranceMs` (default 5).
- The suggestion is `round((median + mean) / 2)`, only when `count >= minSamples` (20) and
  `|bias| >= minAdjustMs` (5); otherwise 0. Positive = player is late → raise `offsetMs`.

## Widgets

- `mountTimingChart(root, deltas, { width=360, height=140, binMs=10, rangeMs=GOOD, showStats=true })`
  → handle: call it to unmount; `.update(deltas)`, `.stats`, `.canvas`. HiDPI aware. Early bars
  cyan, late bars red, red centre line = perfect, dashed line = mean. Without a 2D context (jsdom)
  only the text summary renders. Text re-renders automatically on `setLocale()`.
- `mountBestBadge(root, record | null, { isNewBest, label, showPlays })` → unmount function.
  Renders `BEST 987,654 · 98.12% · S · FC [NEW!]` or `NO RECORD`, with a full aria-label.
  For AI records pass `label: t('records.aiBest')`. The badge is static: remount on locale change.
- Styles are injected once (`<style id="bp-records-style">`), dark neon palette, no innerHTML.

## Wiring into `app.ts` (integrator steps)

1. **Create the store once** in `App` (field + constructor):
   ```ts
   import { RecordStore, TimingCollector, mountBestBadge, mountTimingChart, suggestedOffsetMs } from './records';
   private readonly records = new RecordStore();
   ```
   (Optionally add `recordStorage?: RecordStorage | null` to `AppOptions` and pass it as
   `{ storage: opts.recordStorage }` so `app.test.ts` stays isolated from jsdom localStorage.)
2. **Collect deltas during play**: add `timing: TimingCollector` to `Session`, create it in
   `begin()` (`timing: new TimingCollector()`), and in `pushEffects()` add `s.timing.push(evs);`.
   (Simpler alternative with no session changes: in `finish()` use
   `const deltas = deltasFromNotes(s.engine.notes);` — `JudgeEngine.notes` is `NoteState[]` with
   `headDelta`. Use the collector only if you want live stats during play.)
3. **Submit in `finish()`**, after `result` is built:
   ```ts
   const sub = this.records.submitResult(result.chartId, result.player, result.score, result.rank, result.fullCombo);
   ```
   For files watched via drag-and-drop (`s.fromFile`) you may skip submitting.
4. **Show it on the result screen**, right after `mountResult(...)`:
   ```ts
   const stats = this.screenEl.querySelector<HTMLElement>('.bp-result-stats') ?? this.screenEl;
   const offBadge = mountBestBadge(stats, sub.record, {
     isNewBest: sub.isNewBest && sub.previousBest !== null,   // no "NEW!" on a first play
     label: result.player === 'human' ? undefined : t('records.aiBest'),
   });
   const chart = mountTimingChart(this.screenEl.querySelector('.bp-result') ?? this.screenEl, s.timing.deltas /* or deltas */);
   ```
   Chain both unmounts into `this.unmountScreen` (`const u = this.unmountScreen; this.unmountScreen = () => { chart(); offBadge(); u?.(); };`).
   Only show the offset hint / an "Apply offset" button for human play:
   `this.settings = { ...this.settings, offsetMs: suggestedOffsetMs(this.settings.offsetMs, chart.stats) }` + `saveSettings`.
5. **Song select**: after `mountSongSelect(...)`, for each card `.bp-card[data-id]` call
   `mountBestBadge(card.querySelector('.bp-card-info')!, this.records.get(card.dataset.id!))`.
   Re-run on `records.subscribe(...)` / locale change if the screen stays mounted.

No other module needs to change; `ui/result.ts` and `ui/songSelect.ts` are untouched.
