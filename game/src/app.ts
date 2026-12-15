// BeatPilot application shell (I1): wires clock, chart, judge/score, renderer, input, audio,
// UI screens and the in-browser AI into one state machine.
//
//   loading -> title ⇄ settings
//   title --pick(play|watch)--> countdown -> playing -> result --retry--> countdown
//                                   ⇅ (Esc / tab hidden)
//                                 paused --quit--> title
//
// Game loop (one frame): read clock.now(); in watch mode poll the ReplayPlayer for due input
// events (keyboard events are fed as they arrive in play mode); feed them into JudgeEngine.input;
// call JudgeEngine.update(now); push the produced judgments into the renderer's effect list;
// draw. Everything with side effects (audio, clock, frame scheduler, chart loading, renderer)
// is injectable so the whole flow runs headless in tests with a ManualClock.

import { GameClock } from './core/clock';
import { startLoop as defaultStartLoop } from './core/loop';
import { chartDurationMs, listBuiltinCharts, loadChart as defaultLoadChart } from './core/chart';
import { JudgeEngine } from './core/judge';
import { PlayfieldRenderer, type RenderFrame } from './render';
import { KeyboardInput } from './input';
import { loadSettings, saveSettings, SETTINGS_LIMITS, type Settings, type SettingsStorage } from './settings';
import { SynthSong, playHitSound } from './audio';
import {
  createHeader,
  eligibleOffsetAdjust,
  keyLabel,
  mountResult,
  mountSettings,
  mountSongSelect,
  type OffsetSuggestion,
  type PlayMode,
} from './ui';
import {
  autoplayReplay,
  downloadReplay as defaultDownloadReplay,
  parseReplay,
  ReplayPlayer,
  ReplayRecorder,
} from './ai';
import type { Chart, InputEvent, JudgmentEvent, Lane, Replay, ScoreState } from './core/types';
import { onLocaleChange, playerLabel, t } from './i18n';
import {
  RecordStore,
  TimingCollector,
  analyzeTiming,
  mountBestBadge,
  mountTimingChart,
  type RecordStorage,
  type SubmitResult,
} from './records';

export type AppState =
  | 'loading'
  | 'title'
  | 'settings'
  | 'countdown'
  | 'playing'
  | 'paused'
  | 'result'
  | 'error';

export type { PlayMode };

/** Clock surface the app needs (GameClock satisfies it; tests wrap a ManualClock). */
export interface AppClock {
  now(): number;
  start(atSongMs?: number): void;
  pause(): void;
  resume(): void;
  setOffset?(ms: number): void;
}

export interface Renderer {
  draw(frame: RenderFrame): void;
}

export interface SongInfo {
  id: string;
  title: string;
  level: number;
  bpm: number;
  url: string;
}

export interface ResultInfo {
  chartId: string;
  mode: PlayMode;
  player: Replay['player'];
  score: ScoreState;
  rank: string;
  fullCombo: boolean;
  replay: Replay;
}

export interface AppOptions {
  root: HTMLElement;
  /** Window for keyboard/visibility listeners. Default: global window. */
  win?: Window;
  /** Creates the AudioContext (called lazily on first song start, i.e. in a user gesture). */
  createAudioContext?: () => AudioContext | null;
  createClock?: (ctx: AudioContext | null) => AppClock;
  startLoop?: (fn: (dtMs: number) => void) => () => void;
  createRenderer?: (canvas: HTMLCanvasElement, keyLabels: string[]) => Renderer;
  listCharts?: () => Promise<SongInfo[]>;
  loadChart?: (url: string) => Promise<Chart>;
  settingsStorage?: SettingsStorage | null;
  /** Personal-records backend. Default localStorage; null = memory only (tests). */
  recordStorage?: RecordStorage | null;
  downloadReplay?: (replay: Replay) => void;
  /** Silence before song ms 0 (countdown), default 2000. */
  leadInMs?: number;
  /** Time after the last note before showing the result, default 1000. */
  endPaddingMs?: number;
  githubUrl?: string;
}

/** How long judgment events stay in the renderer's effect list. */
const EFFECT_LIFE_MS = 1000;

function defaultAudioContext(): AudioContext | null {
  try {
    const G = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = G.AudioContext ?? G.webkitAudioContext;
    return Ctor ? new Ctor({ latencyHint: 'interactive' }) : null;
  } catch {
    return null;
  }
}

interface Session {
  chart: Chart;
  url: string;
  mode: PlayMode;
  /** Replay driving watch mode (null in play mode). */
  replay: Replay | null;
  player: ReplayPlayer | null;
  engine: JudgeEngine;
  recorder: ReplayRecorder;
  input: KeyboardInput | null;
  pressed: boolean[];
  effects: JudgmentEvent[];
  song: SynthSong | null;
  clock: AppClock;
  endAt: number;
  /** Watch mode: replay came from a file rather than the autoplay bot. */
  fromFile: boolean;
  /** Judgment deltas for the result-screen timing histogram. */
  timing: TimingCollector;
  /**
   * Monotonic watermark for live player input: max(last engine.update() time, last fed input
   * time). See onPlayerInput (review C1 / SPEC §7).
   */
  inputFloor: number;
}

/**
 * Smallest step used to keep live player inputs strictly increasing in time, so the recorded
 * replay (sorted by t) feeds the engine in exactly the order the live game did.
 */
const INPUT_EPSILON_MS = 0.001;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class App {
  private readonly opts: AppOptions;
  private readonly win: Window;
  private _state: AppState = 'loading';
  private settings: Settings;
  private songs: SongInfo[] = [];
  private readonly chartCache = new Map<string, Chart>();
  private audioCtx: AudioContext | null | undefined = undefined;
  private session: Session | null = null;
  /** Session kept after it ended so Retry works from the result screen. */
  private lastSession: Session | null = null;
  private stopLoop: (() => void) | null = null;
  private unmountScreen: (() => void) | null = null;
  private renderer: Renderer | null = null;
  private lastSongId: string | undefined;
  private _lastResult: ResultInfo | null = null;
  private statusMsg = '';
  private destroyed = false;
  /** Personal bests (human and AI buckets kept apart). */
  readonly records: RecordStore;
  /** Re-renders the result screen (used on a locale switch). */
  private rerenderResult: (() => void) | null = null;
  private readonly offLocale: () => void;

  // DOM
  readonly screenEl: HTMLDivElement;
  readonly stageEl: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  private readonly barEl: HTMLDivElement;
  private readonly overlayEl: HTMLDivElement;

  /** Called whenever the state changes (useful for tests / debugging). */
  onStateChange: ((s: AppState) => void) | null = null;

  constructor(opts: AppOptions) {
    this.opts = opts;
    this.win = opts.win ?? window;
    this.settings = loadSettings(opts.settingsStorage);
    this.records = new RecordStore(opts.recordStorage === undefined ? {} : { storage: opts.recordStorage });

    const root = opts.root;
    root.classList.add('bp-app');
    this.screenEl = el('div', 'bp-app-screen');
    this.stageEl = el('div', 'bp-stage');
    this.barEl = el('div', 'bp-stage-bar');
    this.canvas = el('canvas', 'bp-canvas');
    this.canvas.setAttribute('aria-label', t('app.canvasAria'));
    // Styled here so the renderer keeps its logical 480x720 size out of the CSS layout.
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.overlayEl = el('div', 'bp-stage-overlay');
    const frame = el('div', 'bp-stage-frame');
    frame.append(this.canvas, this.overlayEl);
    this.stageEl.append(this.barEl, frame);
    this.stageEl.hidden = true;
    root.replaceChildren(this.screenEl, this.stageEl);

    this.win.addEventListener('keydown', this.onKeyDown);
    this.win.document.addEventListener('visibilitychange', this.onVisibility);
    this.win.addEventListener('dragover', this.onDragOver);
    this.win.addEventListener('drop', this.onDrop);
    this.offLocale = onLocaleChange(() => this.onLocaleSwitch());
  }

  // ------------------------------------------------------------------ public API

  get state(): AppState {
    return this._state;
  }

  get lastResult(): ResultInfo | null {
    return this._lastResult;
  }

  /** Current judge engine (null outside a song). */
  get engine(): JudgeEngine | null {
    return this.session?.engine ?? null;
  }

  get songList(): readonly SongInfo[] {
    return this.songs;
  }

  getSettings(): Settings {
    return { ...this.settings, keys: [...this.settings.keys] };
  }

  /** Load the song list and show the title screen. */
  async init(): Promise<void> {
    this.setState('loading');
    this.screenEl.replaceChildren(el('p', 'bp-app-loading', t('app.loading')));
    try {
      this.songs = await (this.opts.listCharts ?? listBuiltinCharts)();
    } catch (e) {
      this.showError(t('error.songList', { message: (e as Error).message }));
      return;
    }
    this.showTitle();
  }

  showTitle(): void {
    this.endSession();
    this.setState('title');
    this.stageEl.hidden = true;
    this.screenEl.hidden = false;

    const wrap = el('div', 'bp-app-title');
    const songsEl = el('div', 'bp-app-songs');
    const tools = el('div', 'bp-app-tools bp-screen');
    const settingsBtn = el('button', 'bp-btn bp-btn-ghost', t('app.settings'));
    settingsBtn.type = 'button';
    settingsBtn.dataset.action = 'settings';
    settingsBtn.addEventListener('click', () => this.showSettings());

    const fileLabel = el('label', 'bp-btn bp-btn-ghost bp-app-file', t('app.loadReplay'));
    const file = el('input', 'bp-app-file-input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.hidden = true;
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      if (f) void this.loadReplayFile(f);
      file.value = '';
    });
    fileLabel.append(file);

    const hint = el('span', 'bp-app-hint', t('app.hint', { keys: this.settings.keys.map(keyLabel).join(' ') }));
    const status = el('p', 'bp-app-status', this.statusMsg);
    status.setAttribute('role', 'status');
    tools.append(settingsBtn, fileLabel, hint, status);
    wrap.append(songsEl, tools);
    this.screenEl.replaceChildren(wrap);

    const unmountSongs = mountSongSelect(
      songsEl,
      this.songs,
      (id, mode) => void this.startSong(id, mode),
      { selectedId: this.lastSongId, header: createHeader({ githubUrl: this.opts.githubUrl }) },
    );
    const offBadges = this.mountSongBadges(songsEl);
    this.unmountScreen = () => {
      offBadges();
      unmountSongs();
      wrap.remove();
    };
  }

  showSettings(): void {
    this.endSession();
    this.setState('settings');
    this.stageEl.hidden = true;
    this.screenEl.hidden = false;
    this.unmountScreen = mountSettings(
      this.screenEl,
      this.getSettings(),
      (s) => {
        this.settings = { ...this.settings, ...s, keys: [...s.keys] };
        saveSettings(this.settings, this.opts.settingsStorage);
        this.showTitle();
      },
      { onCancel: () => this.showTitle() },
    );
  }

  /**
   * Start a song. `mode` "play" = keyboard, "watch" = AI: plays `replay` if given, otherwise
   * the perfect autoplay bot.
   */
  async startSong(id: string, mode: PlayMode, replay?: Replay): Promise<void> {
    const info = this.songs.find((s) => s.id === id);
    if (!info) {
      this.showError(t('error.unknownSong', { id }));
      return;
    }
    this.lastSongId = id;
    let chart = this.chartCache.get(info.url);
    if (!chart) {
      try {
        chart = await (this.opts.loadChart ?? defaultLoadChart)(info.url);
      } catch (e) {
        this.showError(t('error.chartLoad', { title: info.title, message: (e as Error).message }));
        return;
      }
      this.chartCache.set(info.url, chart);
    }
    if (this.destroyed) return;
    this.begin(chart, info.url, mode, replay ?? null, replay !== undefined);
  }

  /** Parse a replay (file text / object) and watch it on its chart. */
  async loadReplay(data: unknown): Promise<void> {
    let replay: Replay;
    try {
      replay = parseReplay(data);
    } catch (e) {
      this.setStatus(t('error.invalidReplay', { message: (e as Error).message }));
      return;
    }
    if (!this.songs.some((s) => s.id === replay.chartId)) {
      this.setStatus(t('error.replayUnknownChart', { id: replay.chartId }));
      return;
    }
    this.statusMsg = '';
    await this.startSong(replay.chartId, 'watch', replay);
  }

  async loadReplayFile(file: Blob): Promise<void> {
    let text: string;
    try {
      text = await file.text();
    } catch (e) {
      this.setStatus(t('error.fileRead', { message: (e as Error).message }));
      return;
    }
    await this.loadReplay(text);
  }

  pause(): void {
    const s = this.session;
    if (!s || (this._state !== 'playing' && this._state !== 'countdown')) return;
    s.clock.pause();
    s.song?.stop();
    this.setState('paused');
    this.showPauseOverlay();
  }

  resume(): void {
    const s = this.session;
    if (!s || this._state !== 'paused') return;
    this.ensureAudioRunning();
    s.clock.resume();
    const now = s.clock.now();
    this.startMusic(s, now);
    this.overlayEl.replaceChildren();
    this.setState(now < 0 ? 'countdown' : 'playing');
  }

  /** Restart the current (or last) song in the same mode. */
  retry(): void {
    const s = this.session ?? this.lastSession;
    if (s) {
      this.begin(s.chart, s.url, s.mode, s.fromFile ? s.replay : null, s.fromFile);
    }
  }

  /** Advance the game by one frame (normally driven by the frame loop). */
  tick(): void {
    const s = this.session;
    if (!s || (this._state !== 'playing' && this._state !== 'countdown')) return;
    const now = s.clock.now();

    if (s.player) {
      for (const ev of s.player.poll(now)) this.feed(s, ev);
    }
    this.pushEffects(s, s.engine.update(now));
    if (now > s.inputFloor) s.inputFloor = now;

    if (this._state === 'countdown' && now >= 0) {
      this.setState('playing');
      this.overlayEl.replaceChildren();
    } else if (this._state === 'countdown') {
      this.showCountdown(now);
    }

    const cutoff = now - EFFECT_LIFE_MS;
    if (s.effects.length && s.effects[0].time < cutoff) {
      s.effects = s.effects.filter((e) => e.time >= cutoff);
    }

    this.renderer?.draw({
      now,
      speed: this.settings.speed,
      notes: s.engine.notes,
      pressed: s.pressed,
      effects: s.effects,
      score: s.engine.score,
      title: s.chart.meta.title,
      durationMs: s.endAt - (this.opts.endPaddingMs ?? 1000),
    });

    if (now >= s.endAt && (s.engine.isFinished() || now >= s.endAt + 3000)) this.finish();
  }

  destroy(): void {
    this.destroyed = true;
    this.endSession();
    this.win.removeEventListener('keydown', this.onKeyDown);
    this.win.document.removeEventListener('visibilitychange', this.onVisibility);
    this.win.removeEventListener('dragover', this.onDragOver);
    this.win.removeEventListener('drop', this.onDrop);
    this.offLocale();
    void this.audioCtx?.close?.().catch(() => {});
  }

  // ------------------------------------------------------------------ internals

  private setState(s: AppState): void {
    if (this._state === s) return;
    this._state = s;
    this.opts.root.dataset.state = s;
    this.onStateChange?.(s);
  }

  private setStatus(msg: string): void {
    this.statusMsg = msg;
    const st = this.screenEl.querySelector('.bp-app-status');
    if (st) st.textContent = msg;
  }

  private showError(msg: string): void {
    this.endSession();
    this.setState('error');
    this.stageEl.hidden = true;
    this.screenEl.hidden = false;
    const box = el('div', 'bp-screen bp-app-error');
    box.setAttribute('role', 'alert');
    const back = el('button', 'bp-btn bp-btn-primary', t('error.back'));
    back.type = 'button';
    back.addEventListener('click', () => (this.songs.length ? this.showTitle() : void this.init()));
    box.append(el('h2', '', t('error.title')), el('p', '', msg), back);
    this.screenEl.replaceChildren(box);
  }

  private getAudio(): AudioContext | null {
    if (this.audioCtx === undefined) {
      this.audioCtx = (this.opts.createAudioContext ?? defaultAudioContext)();
    }
    return this.audioCtx;
  }

  private ensureAudioRunning(): void {
    const ctx = this.audioCtx;
    if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => {});
  }

  private startMusic(s: Session, songNowMs: number): void {
    const ctx = this.audioCtx;
    if (!ctx || !s.song) return;
    // clock.now() = elapsed - offsetMs (positive offset = sound is heard late), so the music must
    // follow the raw elapsed song time: elapsed = now + offset.
    const elapsed = songNowMs + this.settings.offsetMs;
    s.song.start(ctx.currentTime + Math.max(0, -elapsed) / 1000, Math.max(0, elapsed));
  }

  private begin(chart: Chart, url: string, mode: PlayMode, replay: Replay | null, fromFile: boolean): void {
    this.endSession();
    this.unmountScreen?.();
    this.unmountScreen = null;
    this.screenEl.hidden = true;
    this.screenEl.replaceChildren();
    this.stageEl.hidden = false;
    this.overlayEl.replaceChildren();

    const ctx = this.getAudio();
    this.ensureAudioRunning();
    const clock = (this.opts.createClock ?? ((c) => new GameClock(c)))(ctx);
    clock.setOffset?.(this.settings.offsetMs);

    // Recreated per song so keycap labels follow the current key bindings.
    const labels = this.settings.keys.map(keyLabel);
    this.renderer = (this.opts.createRenderer ?? ((c, keyLabels) => new PlayfieldRenderer(c, { keyLabels })))(
      this.canvas,
      labels,
    );

    const watchReplay = mode === 'watch' ? (replay ?? autoplayReplay(chart)) : null;
    let song: SynthSong | null = null;
    if (ctx && chart.meta.audio.type === 'synth') {
      try {
        song = new SynthSong(ctx, chart, { volume: this.settings.volume });
      } catch {
        song = null;
      }
    }

    const s: Session = {
      chart,
      url,
      mode,
      replay: watchReplay,
      player: watchReplay ? new ReplayPlayer(watchReplay) : null,
      engine: new JudgeEngine(chart),
      recorder: new ReplayRecorder(),
      input: null,
      pressed: [false, false, false, false],
      effects: [],
      song,
      clock,
      endAt: chartDurationMs(chart) + (this.opts.endPaddingMs ?? 1000),
      fromFile,
      timing: new TimingCollector(),
      inputFloor: -Infinity,
    };
    this.session = s;

    if (mode === 'play') {
      const input = new KeyboardInput(this.win, clock, this.settings.keys, { pointerTarget: this.canvas });
      input.onEvent((ev) => this.onPlayerInput(s, ev));
      s.input = input;
    }

    this.renderStageBar(s);
    this.stageEl.dataset.mode = mode;

    const lead = this.opts.leadInMs ?? 2000;
    clock.start(-lead);
    this.startMusic(s, clock.now());
    this.setState('countdown');
    this.showCountdown(clock.now());
    this.stopLoop = (this.opts.startLoop ?? defaultStartLoop)(() => this.tick());
  }

  /** Keyboard / touch input during play mode (arrives outside the frame loop). */
  private onPlayerInput(s: Session, ev: InputEvent): void {
    if (this.session !== s) return;
    const active = this._state === 'playing' || this._state === 'countdown';
    // While paused only releases are applied, so lanes never stay stuck down.
    if (!active && (ev.down || this._state !== 'paused')) {
      s.pressed[ev.lane] = s.input?.pressed[ev.lane] ?? false;
      return;
    }
    if (ev.down && this.audioCtx) {
      try {
        playHitSound(this.audioCtx, ev.lane, { volume: this.settings.volume * 0.6 });
      } catch {
        /* audio feedback is optional */
      }
    }
    // Review C1 / SPEC §7: latency correction can stamp an input earlier than an update() that
    // already ran (or earlier than a previously fed input). Clamp to a strictly increasing floor
    // so the live engine and the recorded replay (which is sorted by t) see identical input.
    const tClamped = ev.t > s.inputFloor ? ev.t : s.inputFloor + INPUT_EPSILON_MS;
    s.inputFloor = tClamped;
    this.feed(s, tClamped === ev.t ? ev : { t: tClamped, lane: ev.lane, down: ev.down });
  }

  private feed(s: Session, ev: InputEvent): void {
    s.pressed[ev.lane as Lane] = ev.down;
    s.recorder.record(ev);
    this.pushEffects(s, s.engine.input(ev));
  }

  private pushEffects(s: Session, evs: JudgmentEvent[]): void {
    for (const e of evs) s.effects.push(e);
    if (evs.length) s.timing.push(evs);
  }

  private finish(): void {
    const s = this.session;
    if (!s) return;
    this.endSession();

    const keeper = s.engine.scoreKeeper;
    const replay: Replay = s.replay ?? s.recorder.toReplay(s.chart.meta.id, 'human');
    const result: ResultInfo = {
      chartId: s.chart.meta.id,
      mode: s.mode,
      player: replay.player,
      score: s.engine.score,
      rank: keeper.rank(),
      fullCombo: keeper.fullCombo(),
      replay,
    };
    this._lastResult = result;
    // Replays loaded from a file are someone else's run: shown, but not recorded as a best.
    const sub = s.fromFile
      ? null
      : this.records.submitResult(result.chartId, result.player, result.score, result.rank, result.fullCombo);
    this.setState('result');
    this.stageEl.hidden = true;
    this.screenEl.hidden = false;
    // Shared across locale re-renders so an applied suggestion is not offered again.
    const offsetState = { applied: false };
    this.rerenderResult = () => this.mountResultScreen(s, result, sub, offsetState);
    this.rerenderResult();
  }

  /**
   * "Apply suggested offset" for the player's own live play: ≥ 20 timed hits and a residual bias
   * of ≥ 5 ms (eligibleOffsetAdjust). Null when not eligible, already applied, or when clamping
   * to SETTINGS_LIMITS would leave the offset unchanged.
   */
  private offsetSuggestion(s: Session, result: ResultInfo, state: { applied: boolean }): OffsetSuggestion | null {
    if (state.applied || s.fromFile || s.mode !== 'play') return null;
    const adjust = eligibleOffsetAdjust(result.player, analyzeTiming(s.timing.deltas));
    if (adjust === null) return null;
    const { min, max } = SETTINGS_LIMITS.offsetMs;
    const target = (): number => Math.max(min, Math.min(max, Math.round(this.settings.offsetMs + adjust)));
    if (target() === this.settings.offsetMs) return null;
    return {
      adjustMs: adjust,
      onApply: () => {
        const offsetMs = target();
        this.settings = { ...this.settings, offsetMs };
        saveSettings(this.settings, this.opts.settingsStorage);
        state.applied = true;
        return offsetMs;
      },
    };
  }

  private mountResultScreen(
    s: Session,
    result: ResultInfo,
    sub: SubmitResult | null,
    offsetState: { applied: boolean } = { applied: false },
  ): void {
    this.unmountScreen?.();
    const unmountResult = mountResult(
      this.screenEl,
      { score: result.score, rank: result.rank, fullCombo: result.fullCombo, chart: s.chart.meta, player: result.player },
      () => this.retry(),
      () => this.showTitle(),
      {
        onDownloadReplay: () => (this.opts.downloadReplay ?? defaultDownloadReplay)(result.replay),
        offsetSuggestion: this.offsetSuggestion(s, result, offsetState),
      },
    );
    const statsEl = this.screenEl.querySelector<HTMLElement>('.bp-result-stats') ?? this.screenEl;
    const record = sub?.record ?? this.records.get(result.chartId, result.player);
    const offBadge = mountBestBadge(statsEl, record, {
      isNewBest: sub !== null && sub.isNewBest && sub.previousBest !== null, // no "NEW!" on a first play
      label: result.player === 'human' ? undefined : t('records.aiBest'),
    });
    const chart = mountTimingChart(
      this.screenEl.querySelector<HTMLElement>('.bp-result') ?? this.screenEl,
      s.timing.deltas,
      { showStats: true },
    );
    this.unmountScreen = () => {
      chart();
      offBadge();
      unmountResult();
    };
  }

  /** Best-score badge on every song card (human best; AI best when there is none). */
  private mountSongBadges(container: HTMLElement): () => void {
    const offs: Array<() => void> = [];
    for (const card of container.querySelectorAll<HTMLElement>('.bp-card[data-id]')) {
      const id = card.dataset.id;
      const info = card.querySelector<HTMLElement>('.bp-card-info');
      if (!id || !info) continue;
      const human = this.records.get(id);
      const ai = human ? null : this.records.getBestAi(id);
      offs.push(mountBestBadge(info, human ?? ai, ai ? { label: t('records.aiBest') } : {}));
    }
    return () => offs.forEach((f) => f());
  }

  private renderStageBar(s: Session): void {
    const who =
      s.mode === 'play'
        ? t('app.barPlaying')
        : t('app.barWatching', { player: playerLabel(s.replay?.player ?? 'ai') });
    this.barEl.textContent = t('app.bar', { who, title: s.chart.meta.title, level: s.chart.meta.level });
  }

  /** Re-render the visible DOM in the new language (the canvas HUD stays English by design). */
  private onLocaleSwitch(): void {
    this.canvas.setAttribute('aria-label', t('app.canvasAria'));
    switch (this._state) {
      case 'title':
        this.showTitle();
        break;
      case 'settings':
        this.showSettings();
        break;
      case 'result':
        this.rerenderResult?.();
        break;
      case 'paused':
        if (this.session) this.renderStageBar(this.session);
        this.showPauseOverlay();
        break;
      case 'countdown':
      case 'playing':
        if (this.session) this.renderStageBar(this.session);
        break;
      default:
        break;
    }
  }

  private endSession(): void {
    this.rerenderResult = null;
    this.stopLoop?.();
    this.stopLoop = null;
    this.unmountScreen?.();
    this.unmountScreen = null;
    const s = this.session;
    if (s) {
      s.input?.dispose();
      s.song?.stop();
      this.lastSession = s;
      this.session = null;
    }
    this.overlayEl.replaceChildren();
  }

  private showCountdown(now: number): void {
    const n = Math.ceil(-now / 1000);
    const text = n > 0 ? String(Math.min(n, 3)) : '';
    let c = this.overlayEl.querySelector<HTMLElement>('.bp-countdown');
    if (!c) {
      c = el('div', 'bp-countdown');
      c.setAttribute('aria-live', 'polite');
      this.overlayEl.replaceChildren(c);
    }
    if (c.textContent !== text) {
      c.textContent = text;
      if (text) c.setAttribute('aria-label', t('countdown.aria', { n: Number(text) }));
      else c.removeAttribute('aria-label');
    }
  }

  private showPauseOverlay(): void {
    const box = el('div', 'bp-pause');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', t('pause.title'));
    const mk = (label: string, action: string, fn: () => void, primary = false): HTMLButtonElement => {
      const b = el('button', primary ? 'bp-btn bp-btn-primary' : 'bp-btn bp-btn-ghost', label);
      b.type = 'button';
      b.dataset.action = action;
      b.addEventListener('click', fn);
      return b;
    };
    const resume = mk(t('pause.resume'), 'resume', () => this.resume(), true);
    box.append(
      el('h2', '', t('pause.title')),
      resume,
      mk(t('pause.retry'), 'retry', () => this.retry()),
      mk(t('pause.quit'), 'quit', () => this.showTitle()),
    );
    this.overlayEl.replaceChildren(box);
    resume.focus?.();
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.code !== 'Escape' || e.repeat) return;
    if (this._state === 'playing' || this._state === 'countdown') {
      e.preventDefault();
      this.pause();
    } else if (this._state === 'paused') {
      e.preventDefault();
      this.resume();
    }
  };

  private readonly onVisibility = (): void => {
    if (this.win.document.visibilityState === 'hidden') this.pause();
  };

  private readonly onDragOver = (e: DragEvent): void => {
    if (this._state === 'title' || this._state === 'result') e.preventDefault();
  };

  private readonly onDrop = (e: DragEvent): void => {
    if (this._state !== 'title' && this._state !== 'result') return;
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f) void this.loadReplayFile(f);
  };
}
