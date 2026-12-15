// Side panels: metadata form, live validation (issues + stats), test play and shortcut help.

import { STYLES } from '../../audio/music';
import type { ChartMeta, Judgment } from '../../core/types';
import { noteEnd, slugify } from '../model/doc';
import type { ChartEditor } from '../model/editor';
import { SHORTCUT_HELP } from '../model/shortcuts';
import type { TestPlayResult } from '../model/testplay';
import type { Issue, ValidationResult } from '../model/validate';
import { fmtTime, h } from './dom';

// ---------------------------------------------------------------------------------------------
// Meta form
// ---------------------------------------------------------------------------------------------

type NumField = 'bpm' | 'offsetMs' | 'level' | 'lengthMs';
type TextField = 'title' | 'artist' | 'id';

export class MetaPanel {
  readonly el: HTMLElement;
  private readonly inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
  private readonly audioNote: HTMLElement;

  constructor(private readonly ed: ChartEditor) {
    const text = (key: TextField, label: string, wide = false, extra?: HTMLElement) => {
      const input = h('input', { class: 'ed-input', type: 'text', id: `meta-${key}`, spellcheck: 'false', autocomplete: 'off' });
      input.addEventListener('input', () => this.ed.setMeta({ [key]: input.value }, key));
      this.inputs.set(key, input);
      return h('label', { class: `ed-field${wide ? ' wide' : ''}`, for: `meta-${key}` }, label, extra ? h('span', { class: 'row' }, input, extra) : input);
    };
    const num = (key: NumField, label: string, attrs: Record<string, string | number>, extra?: HTMLElement) => {
      const input = h('input', { class: 'ed-input', type: 'number', id: `meta-${key}`, ...attrs });
      input.addEventListener('input', () => {
        const v = input.valueAsNumber;
        const ok = Number.isFinite(v);
        input.setAttribute('aria-invalid', String(!ok));
        if (ok) this.ed.setMeta({ [key]: v }, key);
      });
      this.inputs.set(key, input);
      return h('label', { class: 'ed-field', for: `meta-${key}` }, label, extra ? h('span', { class: 'row' }, input, extra) : input);
    };

    const style = h('select', { class: 'ed-select', id: 'meta-style' });
    for (const name of Object.keys(STYLES)) style.append(h('option', { value: name }, name));
    style.addEventListener('change', () => this.ed.setMeta({ style: style.value }, 'style'));
    this.inputs.set('style', style);

    const seed = h('input', { class: 'ed-input', type: 'number', id: 'meta-seed', step: 1, min: 0 });
    seed.addEventListener('input', () => {
      const v = seed.valueAsNumber;
      if (Number.isInteger(v)) this.ed.setMeta({ seed: v }, 'seed');
    });
    this.inputs.set('seed', seed);

    const slugBtn = h('button', {
      class: 'ed-btn', type: 'button', title: 'Make the id from the title',
      onclick: () => this.ed.setMeta({ id: slugify(this.ed.meta.title) }, 'meta'),
    }, 'From title');
    const fitBtn = h('button', {
      class: 'ed-btn', type: 'button', title: 'Set the length to the last note end + 2 s',
      onclick: () => {
        const end = this.ed.notes.reduce((m, n) => Math.max(m, noteEnd(n)), 0);
        this.ed.setMeta({ lengthMs: Math.max(1000, Math.ceil((end + 2000) / 1000) * 1000) }, 'meta');
      },
    }, 'Fit');
    const diceBtn = h('button', {
      class: 'ed-btn', type: 'button', title: 'Random seed',
      onclick: () => this.ed.setMeta({ seed: Math.floor(Math.random() * 100000) }, 'meta'),
    }, 'Random');

    this.audioNote = h('p', { class: 'ed-field wide', hidden: true });

    this.el = h('section', { class: 'ed-panel', 'aria-labelledby': 'ed-meta-h' },
      h('h2', { id: 'ed-meta-h' }, 'Chart info'),
      h('div', { class: 'ed-form' },
        text('title', 'Title', true),
        text('artist', 'Artist'),
        text('id', 'Id (file name)', false, slugBtn),
        num('bpm', 'BPM', { min: 1, max: 1000, step: 'any' }),
        num('offsetMs', 'Offset (ms, beat 0)', { step: 1 }),
        num('level', 'Level (1–20)', { min: 1, max: 20, step: 1 }),
        num('lengthMs', 'Length (ms)', { min: 1, step: 1 }, fitBtn),
        h('label', { class: 'ed-field', for: 'meta-style' }, 'Synth style', style),
        h('label', { class: 'ed-field', for: 'meta-seed' }, 'Synth seed', h('span', { class: 'row' }, seed, diceBtn)),
        this.audioNote,
      ));
    this.refresh();
  }

  /** Sync inputs from the model, leaving the field being typed in alone. */
  refresh(): void {
    const m: ChartMeta = this.ed.meta;
    const values: Record<string, string> = {
      title: m.title, artist: m.artist, id: m.id,
      bpm: String(m.bpm), offsetMs: String(m.offsetMs), level: String(m.level), lengthMs: String(m.lengthMs),
      style: m.audio.type === 'synth' ? m.audio.style : 'electro',
      seed: m.audio.type === 'synth' ? String(m.audio.seed) : '1',
    };
    const style = this.inputs.get('style') as HTMLSelectElement;
    if (![...style.options].some((o) => o.value === values.style)) {
      // Unknown style from an imported chart: keep it selectable (the synth falls back to electro).
      style.append(h('option', { value: values.style }, `${values.style} (plays as electro)`));
    }
    for (const [k, el] of this.inputs) {
      if (el === document.activeElement) continue;
      if (el.value !== values[k]) el.value = values[k];
      el.removeAttribute('aria-invalid');
    }
    const file = m.audio.type === 'file';
    this.audioNote.hidden = !file;
    this.audioNote.textContent = file ? `This chart uses an audio file (${(m.audio as { src: string }).src}); the editor previews it with the synth. Changing style or seed switches it to synth audio.` : '';
  }
}

// ---------------------------------------------------------------------------------------------
// Validation panel
// ---------------------------------------------------------------------------------------------

export class ValidationPanel {
  readonly el: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly list: HTMLElement;
  private readonly stats: HTMLElement;

  constructor(private readonly onJump: (issue: Issue) => void) {
    this.badge = h('span', { class: 'ed-badge' });
    this.list = h('ul', { class: 'ed-issues', 'aria-live': 'polite' });
    this.stats = h('div', { class: 'ed-stats' });
    this.el = h('section', { class: 'ed-panel', 'aria-labelledby': 'ed-val-h' },
      h('h2', { id: 'ed-val-h' }, 'Validation', this.badge), this.list, this.stats);
  }

  render(v: ValidationResult): void {
    const errors = v.issues.filter((i) => i.severity === 'error').length;
    const warnings = v.issues.length - errors;
    this.badge.className = `ed-badge ${errors ? 'error' : 'ok'}`;
    this.badge.textContent = errors ? `${errors} error${errors > 1 ? 's' : ''}` : warnings ? `valid, ${warnings} warning${warnings > 1 ? 's' : ''}` : 'valid';
    this.list.replaceChildren();
    if (v.issues.length === 0) this.list.append(h('li', { class: 'ed-ok' }, 'Chart passes parseChart: ready to export and play.'));
    for (const issue of v.issues.slice(0, 200)) {
      const li = h('li', {
        class: `ed-issue ${issue.severity}`, tabindex: 0, role: 'button',
        title: issue.t !== undefined ? 'Jump to this spot' : '',
      }, issue.message);
      li.addEventListener('click', () => this.onJump(issue));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.onJump(issue); });
      this.list.append(li);
    }
    if (v.issues.length > 200) this.list.append(h('li', { class: 'ed-issue warning' }, `…and ${v.issues.length - 200} more`));
    const s = v.stats;
    const stat = (label: string, value: string) => h('div', { class: 'ed-stat' }, h('span', {}, label), h('b', {}, value));
    this.stats.replaceChildren(
      stat('Notes', String(s.taps + s.holds)),
      stat('Taps / Holds', `${s.taps} / ${s.holds}`),
      stat('Judgments', String(s.judgments)),
      stat('Duration', fmtTime(s.durationMs).slice(0, -4)),
      stat('Avg NPS', s.nps.toFixed(2)),
      stat('Peak NPS', String(s.peakNps)),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Test play panel
// ---------------------------------------------------------------------------------------------

export interface TestPlayHandlers {
  live(humanize: number): void;
  stopLive(): void;
  sweep(): TestPlayResult[] | null;
}

const JUDGMENTS: Judgment[] = ['PERFECT', 'GREAT', 'GOOD', 'MISS'];
const JUDGMENT_ABBR: Record<Judgment, string> = { PERFECT: 'PF', GREAT: 'GR', GOOD: 'GD', MISS: 'MS' };

export class TestPlayPanel {
  readonly el: HTMLElement;
  private readonly humanize: HTMLSelectElement;
  private readonly liveBtn: HTMLButtonElement;
  private readonly out: HTMLElement;

  constructor(private readonly handlers: TestPlayHandlers) {
    this.humanize = h('select', { class: 'ed-select', id: 'tp-humanize', 'aria-label': 'Bot timing error' },
      h('option', { value: '0' }, 'Perfect bot (0 ms)'),
      h('option', { value: '15' }, 'Sharp human (σ 15 ms)'),
      h('option', { value: '30' }, 'Average human (σ 30 ms)'),
      h('option', { value: '45' }, 'Casual human (σ 45 ms)'),
      h('option', { value: '60' }, 'Beginner (σ 60 ms)'),
    );
    this.liveBtn = h('button', { class: 'ed-btn primary', type: 'button', id: 'tp-live' }, 'Test play');
    this.liveBtn.addEventListener('click', () => {
      if (this.liveBtn.dataset.running === '1') this.handlers.stopLive();
      else this.handlers.live(Number(this.humanize.value));
    });
    const sweepBtn = h('button', { class: 'ed-btn', type: 'button', title: 'Run the bot at 5 timing-error levels instantly' }, 'Difficulty sweep');
    sweepBtn.addEventListener('click', () => {
      const r = this.handlers.sweep();
      if (r) this.showSweep(r);
    });
    this.out = h('div', { class: 'ed-result', 'aria-live': 'polite' });
    this.el = h('section', { class: 'ed-panel', 'aria-labelledby': 'ed-tp-h' },
      h('h2', { id: 'ed-tp-h' }, 'Test play (AI autoplay + JudgeEngine)'),
      h('div', { class: 'ed-row' }, this.humanize, this.liveBtn, sweepBtn),
      this.out);
  }

  setRunning(on: boolean): void {
    this.liveBtn.dataset.running = on ? '1' : '0';
    this.liveBtn.textContent = on ? 'Stop test' : 'Test play';
  }

  clear(): void {
    this.out.replaceChildren();
  }

  message(text: string): void {
    this.out.replaceChildren(h('p', {}, text));
  }

  showResult(r: { score: number; accuracy: number; rank: string; fullCombo: boolean; maxCombo: number; counts: Record<Judgment, number> }, humanize: number): void {
    this.out.replaceChildren(
      h('div', {}, h('span', { class: 'big' }, `${r.rank}  ${r.score.toLocaleString('en-US')}`)),
      h('div', {}, `accuracy ${r.accuracy.toFixed(2)}%  max combo ${r.maxCombo}${r.fullCombo ? '  FULL COMBO' : ''}  (σ ${humanize} ms)`),
      h('div', {}, ...JUDGMENTS.flatMap((j) => [h('span', { class: `j-${j}` }, `${j} ${r.counts[j]}`), '  '])),
    );
  }

  showSweep(results: TestPlayResult[]): void {
    const table = h('table', { class: 'ed-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'σ ms'), h('th', {}, 'Rank'), h('th', {}, 'Acc %'), h('th', {}, 'Score'), ...JUDGMENTS.map((j) => h('th', { class: `j-${j}`, title: j }, JUDGMENT_ABBR[j])))),
      h('tbody', {}, ...results.map((r) => h('tr', {},
        h('td', {}, String(r.humanize)), h('td', {}, r.rank), h('td', {}, r.score.accuracy.toFixed(2)),
        h('td', {}, r.score.score.toLocaleString('en-US')),
        ...JUDGMENTS.map((j) => h('td', {}, String(r.score.counts[j]))),
      ))));
    this.out.replaceChildren(h('p', {}, 'How forgiving is the chart? Bot accuracy by timing error (seeded, reproducible):'), table);
  }
}

// ---------------------------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------------------------

export function helpPanel(): HTMLElement {
  return h('section', { class: 'ed-panel', 'aria-labelledby': 'ed-help-h' },
    h('h2', { id: 'ed-help-h' }, 'Controls'),
    h('dl', { class: 'ed-help' }, ...SHORTCUT_HELP.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
}
