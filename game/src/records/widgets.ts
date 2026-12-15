// Small DOM widgets for records: a timing histogram on <canvas> and a "personal best" badge.
// Dark neon style matching the game (#0b0f1a background, #4cc9f0 cyan, #ff4d6d red).
// All text goes through textContent (no innerHTML) and is localized via ../i18n (t()). Each mount* returns an unmount function.

import { onLocaleChange, t } from '../i18n';
import type { ChartRecord } from './store';
import { analyzeTiming, timingHistogram, type TimingOptions, type TimingStats } from './timing';

export const RECORD_COLORS = {
  bg: '#0b0f1a',
  grid: '#1f2a44',
  cyan: '#4cc9f0',
  red: '#ff4d6d',
  ink: '#f1faee',
  muted: '#9aa7c2',
  gold: '#ffd166',
} as const;

const STYLE_ID = 'bp-records-style';
const CSS = `
.bp-rec-timing{display:flex;flex-direction:column;gap:6px;background:${RECORD_COLORS.bg};border:1px solid ${RECORD_COLORS.grid};border-radius:12px;padding:10px;color:${RECORD_COLORS.ink};font:13px/1.35 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}
.bp-rec-timing canvas{display:block;width:100%;max-width:var(--bp-rec-w,360px);height:auto;aspect-ratio:var(--bp-rec-ar,360/140)}
.bp-rec-timing-stats{margin:0;color:${RECORD_COLORS.muted}}
.bp-rec-timing-hint{margin:0;color:${RECORD_COLORS.cyan}}
.bp-rec-badge{display:inline-flex;align-items:center;gap:8px;padding:4px 10px;border-radius:999px;border:1px solid ${RECORD_COLORS.grid};background:${RECORD_COLORS.bg};color:${RECORD_COLORS.ink};font:600 12px/1.2 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.03em}
.bp-rec-badge-empty{color:${RECORD_COLORS.muted}}
.bp-rec-badge-label{color:${RECORD_COLORS.cyan};text-shadow:0 0 8px rgba(76,201,240,.55)}
.bp-rec-badge-rank{color:${RECORD_COLORS.gold}}
.bp-rec-badge-fc{color:${RECORD_COLORS.red};text-shadow:0 0 8px rgba(255,77,109,.55)}
.bp-rec-badge-new{border-color:${RECORD_COLORS.red};box-shadow:0 0 10px rgba(255,77,109,.45)}
.bp-rec-badge-newtag{color:${RECORD_COLORS.red}}
`;

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const s = doc.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  (doc.head ?? doc.documentElement).append(s);
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function fmtMs(x: number): string {
  const v = Math.round(x * 10) / 10;
  return `${v > 0 ? '+' : ''}${v.toFixed(1)} ms`;
}

/** One-line localized summary of timing stats (used under the chart and as aria-label). */
export function describeTiming(s: TimingStats): string {
  if (!s.count) return t('records.noTiming');
  const bias =
    Math.abs(s.mean) < 1 ? t('records.biasCentred') : s.mean > 0 ? t('records.biasLate') : t('records.biasEarly');
  return t('records.timingSummary', {
    count: s.count,
    mean: fmtMs(s.mean),
    bias,
    std: s.std.toFixed(1),
    early: Math.round(s.earlyPct),
    onTime: Math.round(s.onTimePct),
    late: Math.round(s.latePct),
  });
}

/** Localized offset suggestion sentence, or '' when no change is advised. */
export function describeOffsetHint(s: TimingStats): string {
  if (!s.reliable || s.suggestedOffsetAdjustMs === 0) return '';
  const a = s.suggestedOffsetAdjustMs;
  return a > 0 ? t('records.hintLate', { ms: a }) : t('records.hintEarly', { ms: Math.abs(a) });
}

export interface TimingChartOptions extends TimingOptions {
  /** Logical canvas size (CSS px). Default 360×140. */
  width?: number;
  height?: number;
  /** Histogram bin width / half range (ms). Defaults 10 / GOOD window. */
  binMs?: number;
  rangeMs?: number;
  /** Show the text summary + offset hint under the chart. Default true. */
  showStats?: boolean;
  /** Device pixel ratio override (tests). Default window.devicePixelRatio || 1. */
  dpr?: number;
}

export type TimingChartHandle = (() => void) & {
  /** Redraw with new deltas (e.g. live during calibration). */
  update(deltas: readonly number[]): void;
  readonly stats: TimingStats;
  readonly canvas: HTMLCanvasElement;
};

/**
 * Render a timing histogram (early on the left, late on the right) into `root`.
 * Bars: early half cyan, late half red; red centre line = perfect timing; ink line = mean.
 * Works without a 2D context (jsdom / canvas disabled): only the text summary is shown.
 */
export function mountTimingChart(
  root: HTMLElement,
  deltas: readonly number[],
  opts: TimingChartOptions = {},
): TimingChartHandle {
  const doc = root.ownerDocument;
  ensureStyle(doc);
  const W = Math.max(60, Math.floor(opts.width ?? 360));
  const H = Math.max(40, Math.floor(opts.height ?? 140));
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  const dpr = Math.max(1, opts.dpr ?? view?.devicePixelRatio ?? 1);

  const wrap = el(doc, 'figure', 'bp-rec-timing');
  wrap.style.margin = '0';
  wrap.style.setProperty('--bp-rec-w', `${W}px`);
  wrap.style.setProperty('--bp-rec-ar', `${W}/${H}`);
  const canvas = el(doc, 'canvas');
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.setAttribute('role', 'img');
  const statsP = el(doc, 'figcaption', 'bp-rec-timing-stats');
  const hintP = el(doc, 'p', 'bp-rec-timing-hint');
  wrap.append(canvas);
  if (opts.showStats !== false) wrap.append(statsP, hintP);
  root.append(wrap);

  let stats = analyzeTiming(deltas, opts);

  const draw = (ds: readonly number[]): void => {
    stats = analyzeTiming(ds, opts);
    const text = describeTiming(stats);
    canvas.setAttribute('aria-label', t('records.chartAria', { summary: text }));
    statsP.textContent = text;
    const hint = describeOffsetHint(stats);
    hintP.textContent = hint;
    hintP.hidden = hint === '';

    let ctx: CanvasRenderingContext2D | null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const hist = timingHistogram(ds, opts.binMs, opts.rangeMs);
    const pad = { l: 8, r: 8, t: 10, b: 18 };
    const pw = W - pad.l - pad.r;
    const ph = H - pad.t - pad.b;
    const xOf = (ms: number): number => pad.l + ((ms + hist.rangeMs) / (2 * hist.rangeMs)) * pw;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = RECORD_COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    // Baseline + quarter grid.
    ctx.strokeStyle = RECORD_COLORS.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, pad.t + ph + 0.5);
    ctx.lineTo(pad.l + pw, pad.t + ph + 0.5);
    for (const f of [-1, -0.5, 0.5, 1]) {
      const x = Math.round(xOf(f * hist.rangeMs)) + 0.5;
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + ph);
    }
    ctx.stroke();

    // Bars with neon glow.
    const peak = Math.max(1, hist.peak);
    ctx.save();
    ctx.shadowBlur = 8;
    for (const b of hist.bins) {
      if (!b.count) continue;
      const x0 = xOf(b.from);
      const x1 = xOf(b.to);
      const bh = (b.count / peak) * ph;
      const late = (b.from + b.to) / 2 > 0;
      const color = late ? RECORD_COLORS.red : RECORD_COLORS.cyan;
      ctx.fillStyle = color;
      ctx.shadowColor = color;
      ctx.fillRect(x0 + 1, pad.t + ph - bh, Math.max(1, x1 - x0 - 2), bh);
    }
    ctx.restore();

    // Perfect-timing centre line.
    ctx.strokeStyle = RECORD_COLORS.red;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xOf(0), pad.t - 4);
    ctx.lineTo(xOf(0), pad.t + ph);
    ctx.stroke();

    // Mean marker.
    if (stats.count) {
      const mx = xOf(Math.max(-hist.rangeMs, Math.min(hist.rangeMs, stats.mean)));
      ctx.strokeStyle = RECORD_COLORS.ink;
      ctx.lineWidth = 1;
      ctx.setLineDash?.([3, 3]);
      ctx.beginPath();
      ctx.moveTo(mx, pad.t - 4);
      ctx.lineTo(mx, pad.t + ph);
      ctx.stroke();
      ctx.setLineDash?.([]);
    }

    // Axis labels.
    ctx.fillStyle = RECORD_COLORS.muted;
    ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText(`EARLY -${hist.rangeMs}`, pad.l, H - 5);
    ctx.textAlign = 'center';
    ctx.fillText('0', xOf(0), H - 5);
    ctx.textAlign = 'right';
    ctx.fillText(`+${hist.rangeMs} LATE`, pad.l + pw, H - 5);
  };

  let lastDeltas: readonly number[] = deltas;
  draw(lastDeltas);
  // Re-render text (summary, hint, aria-label) when the language changes.
  const offLocale = onLocaleChange(() => draw(lastDeltas));

  let done = false;
  const unmount = (): void => {
    if (done) return;
    done = true;
    offLocale();
    wrap.remove();
  };
  return Object.defineProperties(unmount, {
    update: {
      value: (ds: readonly number[]) => {
        if (done) return;
        lastDeltas = ds;
        draw(ds);
      },
    },
    stats: { get: () => stats },
    canvas: { value: canvas },
  }) as TimingChartHandle;
}

export interface BestBadgeOptions {
  /** Highlight as a fresh personal best (result screen). */
  isNewBest?: boolean;
  /** Prefix label. Default t('records.best') ("BEST"); pass t('records.aiBest') for AI records. */
  label?: string;
  /** Show play count. Default false. */
  showPlays?: boolean;
}

function fmtScore(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Compact personal-best pill: `BEST 987,654 · 98.12% · S · FC`, or `NO RECORD` when null.
 * Intended for song-select cards and the result screen.
 */
export function mountBestBadge(root: HTMLElement, record: ChartRecord | null, opts: BestBadgeOptions = {}): () => void {
  const doc = root.ownerDocument;
  ensureStyle(doc);
  const badge = el(doc, 'span', 'bp-rec-badge');
  badge.setAttribute('data-records', 'best');
  if (!record) {
    badge.classList.add('bp-rec-badge-empty');
    badge.textContent = t('records.noRecord');
    badge.setAttribute('aria-label', t('records.noRecordAria'));
  } else {
    const defaultLabel = t('records.best');
    const label = opts.label ?? defaultLabel;
    const parts: HTMLElement[] = [
      el(doc, 'span', 'bp-rec-badge-label', label),
      el(doc, 'span', 'bp-rec-badge-score', fmtScore(record.bestScore)),
      el(doc, 'span', 'bp-rec-badge-acc', `${record.bestAccuracy.toFixed(2)}%`),
      el(doc, 'span', 'bp-rec-badge-rank', record.bestRank),
    ];
    if (record.fullCombo) parts.push(el(doc, 'span', 'bp-rec-badge-fc', 'FC'));
    if (opts.showPlays) parts.push(el(doc, 'span', 'bp-rec-badge-plays', `×${record.playCount}`));
    if (opts.isNewBest) {
      badge.classList.add('bp-rec-badge-new');
      parts.push(el(doc, 'span', 'bp-rec-badge-newtag', t('records.newTag')));
    }
    badge.append(...parts);
    const ariaLabel = opts.isNewBest
      ? t('records.newPersonalBest')
      : label === defaultLabel
        ? t('records.personalBest')
        : label;
    const params = {
      label: ariaLabel,
      score: fmtScore(record.bestScore),
      accuracy: record.bestAccuracy.toFixed(2),
      rank: record.bestRank,
      plays: record.playCount,
    };
    badge.setAttribute('aria-label', record.fullCombo ? t('records.bestAriaFc', params) : t('records.bestAria', params));
  }
  root.append(badge);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    badge.remove();
  };
}
