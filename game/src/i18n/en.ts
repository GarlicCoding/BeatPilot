// English message catalog — the SOURCE OF TRUTH for message keys.
//
// Every key here must exist in every other catalog (enforced by the `Catalog` type in
// ./types.ts, so a missing or misspelled key fails `tsc --noEmit`).
// Placeholders use `{name}` and are typed: t('songSelect.playAria', { title }) is required,
// t('songSelect.play') must not get params.
export const en = {
  // ---- language picker (endonyms: identical in every catalog) ----------------------------
  'locale.label': 'Language',
  'locale.en': 'English',
  'locale.ko': '한국어',

  // ---- header (ui/header.ts) --------------------------------------------------------------
  'header.tagline':
    'A 4-lane browser rhythm game — and AI players (vision, RL, autoplay) that learn to play it.',
  'header.github': 'GitHub',
  'header.githubAria': 'BeatPilot source code on GitHub (opens in new tab)',
  'header.editor': 'Chart editor',

  // ---- song select (ui/songSelect.ts) -------------------------------------------------------
  'songSelect.title': 'Select a song',
  'songSelect.hint': 'Arrow keys to browse · Enter to play · W to watch the AI',
  'songSelect.listAria': 'Songs',
  'songSelect.empty': 'No songs found.',
  'songSelect.play': 'Play',
  'songSelect.playAria': 'Play {title}',
  'songSelect.watch': 'Watch AI',
  'songSelect.watchAria': 'Watch AI play {title}',
  'songSelect.levelCap': 'LV',
  'songSelect.levelAria': 'Level {level}',
  'songSelect.bpm': '{bpm} BPM',

  // ---- result (ui/result.ts) ------------------------------------------------------------
  'result.title': 'Result',
  'result.meta': ' — {artist} · LV {level} · {bpm} BPM',
  'result.playedBy': 'Played by {player}',
  'result.rankAria': 'Rank {rank}',
  'result.fullCombo': 'FULL COMBO',
  'result.score': 'Score',
  'result.accuracy': 'Accuracy',
  'result.maxCombo': 'Max combo',
  'result.countsAria': 'Judgment counts',
  'result.retry': 'Retry',
  'result.back': 'Back',
  'result.download': 'Download replay',
  'result.downloadAria': 'Download replay file',
  'result.applyOffset': 'Apply suggested offset ({adjust} ms)',
  'result.applyOffsetAria': 'Change the input offset by {adjust} ms based on this play\'s timing',
  'result.offsetApplied': 'Input offset set to {offset} ms',

  // ---- player labels (result.ts PLAYER_LABELS, app.ts stage bar) ------------------------------
  'player.human': 'You',
  'player.autoplay': 'Autoplay bot',
  'player.vision': 'Vision AI',
  'player.rl': 'RL agent',
  'player.ai': 'AI',

  // ---- judgments / timing / ranks (result.ts counts, render HUD + popups) ----------------------
  'judgment.PERFECT': 'PERFECT',
  'judgment.GREAT': 'GREAT',
  'judgment.GOOD': 'GOOD',
  'judgment.MISS': 'MISS',
  'judgmentShort.PERFECT': 'PF',
  'judgmentShort.GREAT': 'GR',
  'judgmentShort.GOOD': 'GD',
  'judgmentShort.MISS': 'MS',
  'timing.early': 'EARLY',
  'timing.late': 'LATE',
  'rank.S': 'S',
  'rank.A': 'A',
  'rank.B': 'B',
  'rank.C': 'C',
  'rank.D': 'D',

  // ---- canvas HUD (render/hud.ts) — see docs/I18N.md before wiring --------------------------
  'hud.score': 'SCORE',
  'hud.accuracy': 'ACCURACY',
  'hud.combo': 'COMBO',
  'hud.maxCombo': 'MAX {n}',

  // ---- settings (ui/settingsScreen.ts) ----------------------------------------------------
  'settings.title': 'Settings',
  'settings.speed': 'Scroll speed',
  'settings.speedValue': '{value} px/ms',
  'settings.speedHint': 'Higher = notes fall faster and further apart.',
  'settings.offset': 'Audio offset',
  'settings.offsetValue': '{value} ms',
  'settings.offsetHint': 'Positive if you hit late consistently; negative if early.',
  'settings.volume': 'Volume',
  'settings.volumeValue': '{value}%',
  'settings.volumeHint': 'Music and hit sounds.',
  'settings.keys': 'Key bindings',
  'settings.keysHint': 'Click a lane, then press the key you want.',
  'settings.laneCaptureAria': 'Lane {lane}: press a key to bind, Escape to cancel',
  'settings.laneKeyAria': 'Lane {lane} key: {key}. Activate to change',
  'settings.captureStart': 'Press a key for lane {lane}. Escape cancels.',
  'settings.captureCancelled': 'Key binding cancelled.',
  'settings.captureBound': 'Lane {lane} bound to {key}.',
  'settings.keysReset': 'Key bindings reset to {keys}.',
  'settings.save': 'Save',
  'settings.cancel': 'Cancel',
  'settings.resetKeys': 'Reset keys',

  // ---- app shell (app.ts): title tools, stage bar, countdown, pause menu -----------------------
  'app.canvasAria': 'BeatPilot playfield',
  'app.loading': 'Loading songs…',
  'app.settings': 'Settings',
  'app.loadReplay': 'Load replay…',
  'app.hint': 'Keys: {keys} · Esc pauses · drop a .replay.json to watch it',
  'app.barPlaying': 'Playing',
  'app.barWatching': 'Watching {player}',
  'app.bar': '{who} · {title} (Lv {level}) · Esc = pause',
  'countdown.value': '{n}',
  'countdown.aria': 'Starting in {n}',
  'pause.title': 'Paused',
  'pause.resume': 'Resume',
  'pause.retry': 'Retry',
  'pause.quit': 'Quit',

  // ---- errors (app.ts) ------------------------------------------------------------------
  'error.title': 'Something went wrong',
  'error.back': 'Back',
  'error.songList': 'Could not load the song list: {message}',
  'error.unknownSong': 'Unknown song "{id}"',
  'error.chartLoad': 'Could not load "{title}": {message}',
  'error.invalidReplay': 'Invalid replay: {message}',
  'error.replayUnknownChart': 'Replay is for unknown chart "{id}"',
  'error.fileRead': 'Could not read file: {message}',

  // ---- personal records widgets (records/widgets.ts) ------------------------------------------
  'records.best': 'BEST',
  'records.aiBest': 'AI BEST',
  'records.noRecord': 'NO RECORD',
  'records.noRecordAria': 'No personal record yet',
  'records.newTag': 'NEW!',
  'records.personalBest': 'Personal best',
  'records.newPersonalBest': 'New personal best',
  'records.bestAria': '{label}: {score} points, {accuracy} percent, rank {rank}, plays: {plays}',
  'records.bestAriaFc': '{label}: {score} points, {accuracy} percent, rank {rank}, full combo, plays: {plays}',
  'records.noTiming': 'No timing data',
  'records.biasCentred': 'centred',
  'records.biasEarly': 'early',
  'records.biasLate': 'late',
  'records.timingSummary':
    '{count} hits · mean {mean} ({bias}) · σ {std} ms · early {early}% / on time {onTime}% / late {late}%',
  'records.hintLate': 'You tend to hit late: try raising the input offset by {ms} ms.',
  'records.hintEarly': 'You tend to hit early: try lowering the input offset by {ms} ms.',
  'records.chartAria': 'Timing histogram: {summary}',
} as const;
