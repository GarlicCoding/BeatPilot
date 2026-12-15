// Editor application shell: wires the ChartEditor model to the toolbar, timeline canvas, side
// panels, keyboard shortcuts, preview audio, live test play and draft autosave.

import { SynthSong } from '../../audio/synth';
import { ChartError, chartDurationMs, listBuiltinCharts, loadChart } from '../../core/chart';
import { SmoothedAudioTime } from '../../core/clock';
import type { Judgment } from '../../core/types';
import { chartFileName } from '../model/doc';
import { ChartEditor } from '../model/editor';
import { SNAP_DIVISIONS, divisionLabel } from '../model/grid';
import { LiveTestPlay } from '../model/livetest';
import { actionForKey, type EditorAction } from '../model/shortcuts';
import { defaultStorage, loadDraft, saveDraft } from '../model/storage';
import { difficultySweep } from '../model/testplay';
import { Transport } from '../model/transport';
import type { Issue } from '../model/validate';
import { byId, downloadText, fmtTime, h } from './dom';
import { MetaPanel, TestPlayPanel, ValidationPanel, helpPanel } from './panels';
import { TimelineView } from './timeline';

const AUTOSAVE_DELAY_MS = 600;
/** Audio scheduling lead so the first notes are not cut. */
const LEAD_S = 0.12;

type AudioCtor = typeof AudioContext;

export class EditorApp {
  readonly editor: ChartEditor;
  private readonly timeline: TimelineView;
  private readonly meta: MetaPanel;
  private readonly validation: ValidationPanel;
  private readonly testPanel: TestPlayPanel;
  private readonly storage = defaultStorage();
  private readonly transport: Transport;
  private audio: AudioContext | null = null;
  private smoothTime: SmoothedAudioTime | null = null;
  private song: SynthSong | null = null;
  private live: { play: LiveTestPlay; ids: number[]; judgments: Map<number, Judgment>; humanize: number } | null = null;
  /** Judgments of the last finished test play, shown until the chart changes. */
  private lastJudgments: Map<number, Judgment> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly el = {
    undo: byId<HTMLButtonElement>('ed-undo'),
    redo: byId<HTMLButtonElement>('ed-redo'),
    del: byId<HTMLButtonElement>('ed-delete'),
    snap: byId<HTMLSelectElement>('ed-snap'),
    snapOn: byId<HTMLButtonElement>('ed-snap-on'),
    play: byId<HTMLButtonElement>('ed-play'),
    time: byId('ed-time'),
    status: byId('ed-status'),
    file: byId<HTMLInputElement>('ed-file'),
    builtin: byId<HTMLSelectElement>('ed-builtin'),
    canvas: byId<HTMLCanvasElement>('ed-canvas'),
  };

  constructor() {
    const draft = loadDraft(this.storage);
    this.editor = new ChartEditor(draft?.chart);
    const perf = () => performance.now();
    this.transport = new Transport(() => (this.smoothTime ? this.smoothTime.read() : perf()) / 1000);

    this.timeline = new TimelineView(this.el.canvas, this.editor, (ms) => this.seek(ms), () => this.scheduleSave());
    if (draft) {
      if (draft.prefs.division && (SNAP_DIVISIONS as readonly number[]).includes(draft.prefs.division)) this.editor.division = draft.prefs.division;
      if (draft.prefs.pxPerMs) this.timeline.vp.zoomAt(draft.prefs.pxPerMs / this.timeline.vp.pxPerMs, this.timeline.vp.baseY);
      if (draft.prefs.scrollMs !== undefined) this.timeline.vp.setScroll(draft.prefs.scrollMs);
      const when = draft.savedAt ? ` (saved ${new Date(draft.savedAt).toLocaleString()})` : '';
      this.status(`Draft restored${when}.`, 'ok');
    }

    this.meta = new MetaPanel(this.editor);
    this.validation = new ValidationPanel((i) => this.jumpTo(i));
    this.testPanel = new TestPlayPanel({
      live: (hz) => this.startLiveTest(hz),
      stopLive: () => this.stopPlayback(true),
      sweep: () => {
        const chart = this.editor.validate().chart;
        if (!chart) { this.testPanel.message('Fix the validation errors first: the bot only plays valid charts.'); return null; }
        return difficultySweep(chart);
      },
    });
    byId('ed-side').append(this.meta.el, this.validation.el, this.testPanel.el, helpPanel());

    this.bindToolbar();
    this.bindKeys();
    this.editor.onChange((kind) => this.onModelChange(kind));
    this.onModelChange('doc');
    this.onModelChange('settings');
    void this.loadBuiltinList();
    void this.loadFromQuery();

    const loop = () => {
      this.frame();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  // ------------------------------------------------------------------------------------------
  // Model → view
  // ------------------------------------------------------------------------------------------

  private onModelChange(kind: 'doc' | 'selection' | 'settings'): void {
    const ed = this.editor;
    if (kind === 'doc') {
      if (this.live) this.stopPlayback(true, 'Test play stopped: the chart changed.');
      else this.testPanel.clear(); // earlier results are stale now
      this.lastJudgments = null;
      this.meta.refresh();
      this.validation.render(ed.validate());
      this.scheduleSave();
      document.title = `${ed.meta.title || 'Untitled'} · BeatPilot — Chart Editor`;
    }
    if (kind === 'settings') {
      this.el.snap.value = String(ed.division);
      this.el.snapOn.setAttribute('aria-pressed', String(ed.snapEnabled));
      this.el.snapOn.textContent = ed.snapEnabled ? 'On' : 'Off';
      this.scheduleSave();
    }
    this.el.undo.disabled = !ed.history.canUndo;
    this.el.redo.disabled = !ed.history.canRedo;
    this.el.undo.title = ed.history.undoLabel ? `Undo ${ed.history.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
    this.el.redo.title = ed.history.redoLabel ? `Redo ${ed.history.redoLabel} (Ctrl+Y)` : 'Redo (Ctrl+Y)';
    this.el.del.disabled = ed.selection.size === 0;
    this.timeline.invalidate();
  }

  private status(text: string, kind: 'ok' | 'error' | '' = ''): void {
    this.el.status.textContent = text;
    this.el.status.className = `ed-status ${kind}`;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => { this.el.status.textContent = ''; }, kind === 'error' ? 10000 : 5000);
  }

  private jumpTo(issue: Issue): void {
    if (issue.t !== undefined) {
      this.timeline.vp.ensureVisible(issue.t, this.timeline.vp.height / 3);
      this.timeline.invalidate();
    }
    if (issue.noteIds.length) this.editor.selectOnly(issue.noteIds);
  }

  // ------------------------------------------------------------------------------------------
  // Autosave
  // ------------------------------------------------------------------------------------------

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), AUTOSAVE_DELAY_MS);
  }

  private saveNow(): void {
    this.saveTimer = null;
    const vp = this.timeline.vp;
    const ok = saveDraft(this.storage, this.editor.toChart(), { division: this.editor.division, pxPerMs: vp.pxPerMs, scrollMs: vp.scrollMs });
    if (!ok && this.storage) this.status('Could not save the draft (storage full or blocked). Export to keep your work.', 'error');
  }

  // ------------------------------------------------------------------------------------------
  // Toolbar
  // ------------------------------------------------------------------------------------------

  private bindToolbar(): void {
    const ed = this.editor;
    for (const d of SNAP_DIVISIONS) this.el.snap.append(h('option', { value: d }, divisionLabel(d)));
    this.el.snap.addEventListener('change', () => ed.setDivision(Number(this.el.snap.value)));
    this.el.snapOn.addEventListener('click', () => ed.setSnapEnabled(!ed.snapEnabled));
    byId('ed-new').addEventListener('click', () => {
      this.stopPlayback(true);
      ed.newChart();
      this.transport.cursorMs = 0;
      this.timeline.vp.setScroll(0);
      this.status('New chart (Undo brings the previous one back).');
    });
    byId('ed-import').addEventListener('click', () => this.el.file.click());
    this.el.file.addEventListener('change', () => void this.importFile());
    byId('ed-export').addEventListener('click', () => this.exportChart());
    this.el.undo.addEventListener('click', () => this.act('undo'));
    this.el.redo.addEventListener('click', () => this.act('redo'));
    this.el.del.addEventListener('click', () => this.act('delete'));
    byId('ed-zoom-in').addEventListener('click', () => this.act('zoomIn'));
    byId('ed-zoom-out').addEventListener('click', () => this.act('zoomOut'));
    this.el.play.addEventListener('click', () => this.act('playPause'));
    byId('ed-stop').addEventListener('click', () => this.act('stop'));
    this.el.builtin.addEventListener('change', () => {
      const url = this.el.builtin.value;
      this.el.builtin.value = '';
      if (url) void this.openUrl(url);
    });
  }

  private async loadBuiltinList(): Promise<void> {
    try {
      const list = await listBuiltinCharts();
      for (const c of list) this.el.builtin.append(h('option', { value: c.url }, `${c.title} (Lv ${c.level}, ${c.bpm} BPM)`));
    } catch {
      this.el.builtin.hidden = true; // charts index not available (e.g. dev without copy step)
    }
  }

  /** `editor.html?chart=charts/x.json` opens that chart (handy for "edit this chart" links). */
  private async loadFromQuery(): Promise<void> {
    const url = new URLSearchParams(location.search).get('chart');
    if (url) await this.openUrl(url);
  }

  private async openUrl(url: string): Promise<void> {
    try {
      const chart = await loadChart(url);
      this.stopPlayback(true);
      this.editor.loadChart(chart, 'Open chart');
      this.transport.cursorMs = 0;
      this.timeline.vp.setScroll(0);
      this.status(`Opened "${chart.meta.title}" (${chart.notes.length} notes).`, 'ok');
    } catch (e) {
      this.status(`Could not open chart: ${(e as Error).message}`, 'error');
    }
  }

  private async importFile(): Promise<void> {
    const f = this.el.file.files?.[0];
    this.el.file.value = '';
    if (!f) return;
    try {
      const text = await f.text();
      this.stopPlayback(true);
      const r = this.editor.importJson(text);
      this.transport.cursorMs = 0;
      this.timeline.vp.setScroll(0);
      this.status(r.message, r.valid ? 'ok' : 'error');
    } catch (e) {
      this.status(e instanceof ChartError ? `Import failed: ${e.message}` : `Import failed: ${(e as Error).message}`, 'error');
    }
  }

  private exportChart(): void {
    try {
      const text = this.editor.exportJson();
      downloadText(chartFileName(this.editor.meta), text);
      this.status(`Exported ${chartFileName(this.editor.meta)}.`, 'ok');
    } catch (e) {
      if (!(e instanceof ChartError)) throw e;
      const first = this.editor.validate().issues.find((i) => i.severity === 'error');
      this.status(`Cannot export yet: ${first?.message ?? e.message} See the Validation panel.`, 'error');
    }
  }

  // ------------------------------------------------------------------------------------------
  // Keyboard
  // ------------------------------------------------------------------------------------------

  private bindKeys(): void {
    window.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      const action = actionForKey(e);
      if (!action) return;
      // In form fields only the global save shortcut applies; everything else is normal typing.
      if (typing && action !== 'save') return;
      if (t?.tagName === 'BUTTON' && (action === 'playPause' || action === 'stop')) return; // let buttons activate
      e.preventDefault();
      this.act(action);
    });
  }

  private act(a: EditorAction): void {
    const ed = this.editor;
    const vp = this.timeline.vp;
    switch (a) {
      case 'undo': if (!ed.undo()) this.status('Nothing to undo.'); break;
      case 'redo': if (!ed.redo()) this.status('Nothing to redo.'); break;
      case 'delete': ed.deleteSelection(); break;
      case 'selectAll': ed.selectAll(); break;
      case 'deselect':
        if (this.timeline.ix.active) { this.timeline.ix.cancel(); this.timeline.invalidate(); } else ed.clearSelection();
        break;
      case 'copy': {
        const n = ed.copySelection();
        if (n) this.status(`Copied ${n} note${n > 1 ? 's' : ''}. Ctrl+V pastes at the cursor.`);
        break;
      }
      case 'paste':
        if (ed.paste(this.transport.position()).length === 0) this.status('Clipboard is empty: select notes and press Ctrl+C.');
        break;
      case 'duplicate': ed.duplicateSelection(); break;
      case 'nudgeLater': ed.nudgeSelection(1); break;
      case 'nudgeEarlier': ed.nudgeSelection(-1); break;
      case 'laneLeft': ed.moveSelection(0, -1); break;
      case 'laneRight': ed.moveSelection(0, 1); break;
      case 'toggleType': ed.toggleTypeOfSelection(); break;
      case 'mirror': ed.mirrorSelection(); break;
      case 'quantize': if (!ed.quantizeSelection()) this.status('Selection is already on the grid.'); break;
      case 'playPause': this.togglePlay(); break;
      case 'stop': this.stopPlayback(true); break;
      case 'zoomIn': this.timeline.zoom(1.25, vp.timeToY(this.transport.position())); break;
      case 'zoomOut': this.timeline.zoom(0.8, vp.timeToY(this.transport.position())); break;
      case 'snapFiner':
      case 'snapCoarser': {
        const list = SNAP_DIVISIONS as readonly number[];
        const i = list.indexOf(ed.division);
        const j = Math.min(list.length - 1, Math.max(0, (i < 0 ? 3 : i) + (a === 'snapFiner' ? 1 : -1)));
        ed.setDivision(list[j]);
        this.status(`Snap ${divisionLabel(list[j])}`);
        break;
      }
      case 'toggleSnap': ed.setSnapEnabled(!ed.snapEnabled); break;
      case 'save': this.saveNow(); this.exportChart(); break;
    }
  }

  // ------------------------------------------------------------------------------------------
  // Playback, preview audio and live test play
  // ------------------------------------------------------------------------------------------

  private ensureAudio(): AudioContext | null {
    if (this.audio) return this.audio;
    const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) return null;
    try {
      this.audio = new Ctor();
      this.smoothTime = new SmoothedAudioTime(this.audio, () => performance.now(), 0.1, 40, 60);
    } catch {
      this.audio = null;
    }
    return this.audio;
  }

  private seek(ms: number): void {
    const wasPlaying = this.transport.playing && !this.live;
    if (this.live) this.stopPlayback(true);
    if (wasPlaying) {
      this.startPlayback(ms);
    } else {
      this.transport.seek(ms);
    }
    this.timeline.invalidate();
  }

  private togglePlay(): void {
    if (this.transport.playing) this.stopPlayback(false);
    else this.startPlayback(this.transport.cursorMs);
  }

  private startPlayback(fromMs: number, endMs?: number): void {
    this.song?.stop();
    const ctx = this.ensureAudio();
    if (ctx && ctx.state === 'suspended') void ctx.resume();
    this.smoothTime?.resync();
    const chart = this.editor.toChart();
    const stopAt = endMs ?? chartDurationMs(chart) + 500;
    const when = this.transport.play(fromMs, LEAD_S, stopAt);
    if (ctx) {
      try {
        this.song = new SynthSong(ctx, chart, { volume: 0.7 });
        // Transport time is the smoothed audio clock, so "when" is directly an AudioContext time.
        this.song.start(this.smoothTime ? when : ctx.currentTime + LEAD_S, fromMs);
      } catch {
        this.song = null;
        this.status('Audio preview unavailable; playing silently.', 'error');
      }
    }
    this.el.play.textContent = 'Pause';
  }

  private stopPlayback(rewind: boolean, message?: string): void {
    this.song?.stop();
    this.song = null;
    this.transport.stop(rewind);
    this.el.play.textContent = 'Play';
    if (this.live) {
      const lv = this.live;
      this.live = null;
      this.testPanel.setRunning(false);
      this.timeline.overlay = { playheadMs: this.transport.position(), playing: false };
      if (message) this.testPanel.message(message);
      else if (!lv.play.done) this.testPanel.message('Test play stopped.');
    }
    this.timeline.invalidate();
  }

  private startLiveTest(humanize: number): void {
    const chart = this.editor.validate().chart;
    if (!chart) {
      this.testPanel.message('Fix the validation errors first: the bot only plays valid charts.');
      return;
    }
    this.stopPlayback(true);
    this.lastJudgments = null;
    const play = new LiveTestPlay(chart, { humanize, seed: 1 });
    // Valid charts are in canonical order, which matches the editor's note order one-to-one.
    this.live = { play, ids: this.editor.notes.map((n) => n.id), judgments: new Map(), humanize };
    this.transport.cursorMs = 0;
    const first = chart.notes[0]?.t ?? 0;
    this.startPlayback(Math.max(0, first - 1500), play.endMs);
    this.testPanel.setRunning(true);
    this.testPanel.message('Bot is playing… judgments appear on the notes.');
  }

  private frame(): void {
    const tr = this.transport;
    const ended = tr.tick();
    const pos = tr.position();
    const lv = this.live;
    if (lv) {
      for (const ev of lv.play.advance(pos)) {
        if (ev.part === 'head') { const id = lv.ids[ev.noteIndex]; if (id !== undefined) lv.judgments.set(id, ev.judgment); }
      }
      const s = lv.play.score;
      const last = lv.play.recent[lv.play.recent.length - 1];
      this.timeline.overlay = {
        playheadMs: pos, playing: tr.playing, judgments: lv.judgments,
        hud: [
          `SCORE ${s.score.toLocaleString('en-US')}`,
          `combo ${s.combo}  judged ${s.judged}/${s.total}  miss ${s.counts.MISS}`,
          last ? `${last.judgment}${last.delta !== null ? ` ${last.delta > 0 ? '+' : ''}${Math.round(last.delta)}ms` : ''}` : '',
        ],
      };
      if (ended || lv.play.done) {
        lv.play.finish();
        const sc = lv.play.score;
        this.testPanel.showResult({ ...sc, rank: lv.play.rank, fullCombo: sc.counts.MISS === 0 }, lv.humanize);
        this.song?.stop();
        this.song = null;
        tr.stop(true);
        this.live = null;
        this.testPanel.setRunning(false);
        this.el.play.textContent = 'Play';
        this.lastJudgments = lv.judgments;
      }
    } else {
      this.timeline.overlay = { playheadMs: pos, playing: tr.playing, judgments: this.lastJudgments ?? undefined };
      if (ended) { this.song = null; this.el.play.textContent = 'Play'; }
    }
    if (tr.playing) this.timeline.follow(pos);
    this.el.time.textContent = fmtTime(Math.max(0, pos));
    this.timeline.frame();
  }
}
