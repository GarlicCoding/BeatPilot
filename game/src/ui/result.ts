// Result screen: big rank letter, score, accuracy, judgment breakdown, max combo,
// FULL COMBO badge, Retry / Back / Download replay actions and an optional
// "Apply suggested offset" button (timing analysis of a human play).
//
// Keyboard: R = Retry, Escape = Back.
import type { ChartMeta, Judgment, ScoreState } from '../core/types';
import { playerLabel as labelForPlayer, t } from '../i18n';
import { Disposer, h, mountInto } from './dom';

export interface ResultData {
  score: ScoreState;
  rank: string;
  fullCombo: boolean;
  chart: ChartMeta;
  /** Who played: "human" | "autoplay" | "vision" | "rl" (free text accepted). */
  player: string;
}

export interface OffsetSuggestion {
  /** Change to add to Settings.offsetMs (integer ms, non-zero). */
  adjustMs: number;
  /** Apply the change (persist settings); returns the resulting offsetMs for the confirmation. */
  onApply: () => number;
}

export interface ResultOptions {
  /** When provided, a "Download replay" button is shown and calls this. */
  onDownloadReplay?: () => void;
  /** When provided, an "Apply suggested offset" button is shown (the caller decides eligibility). */
  offsetSuggestion?: OffsetSuggestion | null;
}

/** Thresholds for showing an offset suggestion (see docs/RECORDS.md). */
export const OFFSET_SUGGESTION_MIN_HITS = 20;
export const OFFSET_SUGGESTION_MIN_MS = 5;

/**
 * Offset change worth offering after a play, or null: only for human plays with at least
 * OFFSET_SUGGESTION_MIN_HITS timed hits and |suggestion| ≥ OFFSET_SUGGESTION_MIN_MS.
 */
export function eligibleOffsetAdjust(
  player: string,
  stats: { count: number; suggestedOffsetAdjustMs: number },
): number | null {
  if (player !== 'human') return null;
  if (!(stats.count >= OFFSET_SUGGESTION_MIN_HITS)) return null;
  const adj = stats.suggestedOffsetAdjustMs;
  if (!Number.isFinite(adj) || Math.abs(adj) < OFFSET_SUGGESTION_MIN_MS) return null;
  return Math.round(adj);
}

/** "+12" / "-7" / "0" (explicit sign for offsets). */
export function formatSignedMs(ms: number): string {
  const v = Math.round(ms);
  return v > 0 ? `+${v}` : String(v);
}

const JUDGMENTS: Judgment[] = ['PERFECT', 'GREAT', 'GOOD', 'MISS'];

/** "1234567" → "1,234,567" without relying on the runtime locale. */
export function formatScore(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatAccuracy(acc: number): string {
  return `${acc.toFixed(2)}%`;
}

export function mountResult(
  root: HTMLElement,
  result: ResultData,
  onRetry: () => void,
  onBack: () => void,
  opts: ResultOptions = {},
): () => void {
  const d = new Disposer();
  const { score, rank, fullCombo, chart, player } = result;
  const playerLabel = labelForPlayer(player);
  const rankClass = /^[SABCD]$/.test(rank) ? rank.toLowerCase() : 'd';

  const retry = h('button', { type: 'button', class: 'bp-btn bp-btn-primary', 'data-action': 'retry' }, t('result.retry'));
  const back = h('button', { type: 'button', class: 'bp-btn bp-btn-ghost', 'data-action': 'back' }, t('result.back'));
  d.listen(retry, 'click', () => onRetry());
  d.listen(back, 'click', () => onBack());

  let download: HTMLButtonElement | null = null;
  if (opts.onDownloadReplay) {
    const cb = opts.onDownloadReplay;
    download = h(
      'button',
      { type: 'button', class: 'bp-btn bp-btn-ghost', 'data-action': 'download',
        'aria-label': t('result.downloadAria') },
      t('result.download'),
    );
    d.listen(download, 'click', () => cb());
  }

  let applyOffset: HTMLButtonElement | null = null;
  let toast: HTMLElement | null = null;
  const sug = opts.offsetSuggestion;
  if (sug && Number.isFinite(sug.adjustMs) && sug.adjustMs !== 0) {
    const adjust = formatSignedMs(sug.adjustMs);
    const btn = h(
      'button',
      { type: 'button', class: 'bp-btn bp-btn-ghost bp-apply-offset', 'data-action': 'apply-offset',
        'aria-label': t('result.applyOffsetAria', { adjust }) },
      t('result.applyOffset', { adjust }),
    );
    const status = h('p', { class: 'bp-offset-toast', role: 'status', 'aria-live': 'polite' });
    status.hidden = true;
    d.listen(btn, 'click', () => {
      if (btn.disabled) return;
      const offset = sug.onApply();
      btn.disabled = true;
      btn.hidden = true;
      status.textContent = t('result.offsetApplied', { offset: formatSignedMs(offset) });
      status.hidden = false;
      retry.focus({ preventScroll: true });
    });
    applyOffset = btn;
    toast = status;
  }

  const counts = h('dl', { class: 'bp-counts', 'aria-label': t('result.countsAria') });
  for (const j of JUDGMENTS) {
    counts.append(
      h(
        'div',
        { class: `bp-count bp-count-${j.toLowerCase()}` },
        h('dt', {}, t(`judgment.${j}` as const)),
        h('dd', { 'data-judgment': j }, String(score.counts[j] ?? 0)),
      ),
    );
  }

  const screen = h(
    'section',
    { class: 'bp-screen bp-result', 'aria-labelledby': 'bp-result-h' },
    h('h2', { class: 'bp-screen-title', id: 'bp-result-h' }, t('result.title')),
    h(
      'p',
      { class: 'bp-result-song' },
      h('span', { class: 'bp-result-title' }, chart.title),
      h('span', { class: 'bp-result-meta' }, t('result.meta', { artist: chart.artist, level: chart.level, bpm: chart.bpm })),
    ),
    h('p', { class: 'bp-result-player' }, t('result.playedBy', { player: playerLabel })),
    h(
      'div',
      { class: 'bp-result-main' },
      h(
        'div',
        { class: `bp-rank bp-rank-${rankClass}`, role: 'img', 'aria-label': t('result.rankAria', { rank }) },
        rank,
      ),
      h(
        'div',
        { class: 'bp-result-stats' },
        fullCombo
          ? h('p', { class: 'bp-fc-badge', role: 'status' }, t('result.fullCombo'))
          : null,
        h(
          'dl',
          { class: 'bp-stat-list' },
          stat(t('result.score'), formatScore(score.score), 'score'),
          stat(t('result.accuracy'), formatAccuracy(score.accuracy), 'accuracy'),
          stat(t('result.maxCombo'), String(score.maxCombo), 'max-combo'),
        ),
      ),
    ),
    counts,
    h('div', { class: 'bp-actions' }, retry, back, download, applyOffset),
    toast,
  );

  d.listen<KeyboardEvent>(window, 'keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.repeat) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onBack();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      onRetry();
    }
  });

  const unmount = mountInto(root, screen, d);
  retry.focus({ preventScroll: true });
  return unmount;
}

function stat(label: string, value: string, key: string): HTMLElement {
  return h(
    'div',
    { class: 'bp-stat' },
    h('dt', {}, label),
    h('dd', { 'data-stat': key }, value),
  );
}
