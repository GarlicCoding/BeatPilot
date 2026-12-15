// Song select screen: a grid of song cards with roving-focus keyboard navigation.
//
// Keyboard: ←/→/↑/↓ move selection, Home/End jump, Enter = Play, W = Watch AI.
import { t } from '../i18n';
import { Disposer, h, mountInto } from './dom';

/** Minimal song info; compatible with listBuiltinCharts() entries and ChartMeta. */
export interface SongEntry {
  id: string;
  title: string;
  level: number;
  bpm: number;
  artist?: string;
}

export type PlayMode = 'play' | 'watch';

export interface SongSelectOptions {
  /** id of the initially selected song (e.g. the last one played). */
  selectedId?: string;
  /** Optional header element placed above the list (e.g. createHeader()). */
  header?: HTMLElement;
}

/** Map a 1..10+ level to a difficulty tier used for colouring. */
export function levelTier(level: number): 'easy' | 'normal' | 'hard' | 'expert' {
  if (level <= 3) return 'easy';
  if (level <= 6) return 'normal';
  if (level <= 8) return 'hard';
  return 'expert';
}

/**
 * Mount the song select screen.
 * @param onPick called with the song id and the chosen mode ("play" or "watch").
 * @returns unmount function.
 */
export function mountSongSelect(
  root: HTMLElement,
  charts: readonly SongEntry[],
  onPick: (id: string, mode: PlayMode) => void,
  opts: SongSelectOptions = {},
): () => void {
  const d = new Disposer();
  const cards: HTMLElement[] = [];
  let selected = Math.max(0, charts.findIndex((c) => c.id === opts.selectedId));

  const list = h('ul', { class: 'bp-song-list', role: 'list', 'aria-label': t('songSelect.listAria') });

  charts.forEach((song, i) => {
    const titleId = `bp-song-title-${i}`;
    const tier = levelTier(song.level);
    const play = h(
      'button',
      { type: 'button', class: 'bp-btn bp-btn-primary', 'data-action': 'play',
        'aria-label': t('songSelect.playAria', { title: song.title }) },
      t('songSelect.play'),
    );
    const watch = h(
      'button',
      { type: 'button', class: 'bp-btn bp-btn-ghost', 'data-action': 'watch',
        'aria-label': t('songSelect.watchAria', { title: song.title }) },
      t('songSelect.watch'),
    );
    d.listen(play, 'click', (e) => { e.stopPropagation(); onPick(song.id, 'play'); });
    d.listen(watch, 'click', (e) => { e.stopPropagation(); onPick(song.id, 'watch'); });

    const card = h(
      'li',
      { class: 'bp-card', tabindex: -1, 'data-id': song.id, 'aria-labelledby': titleId },
      h(
        'div',
        { class: `bp-level bp-tier-${tier}`, 'aria-label': t('songSelect.levelAria', { level: song.level }) },
        h('span', { class: 'bp-level-cap', 'aria-hidden': 'true' }, t('songSelect.levelCap')),
        h('span', { class: 'bp-level-num', 'aria-hidden': 'true' }, String(song.level)),
      ),
      h(
        'div',
        { class: 'bp-card-info' },
        h('h3', { class: 'bp-card-title', id: titleId }, song.title),
        song.artist ? h('p', { class: 'bp-card-artist' }, song.artist) : null,
        h('p', { class: 'bp-card-bpm' }, t('songSelect.bpm', { bpm: formatBpm(song.bpm) })),
      ),
      h('div', { class: 'bp-card-actions' }, play, watch),
    );
    d.listen(card, 'click', () => select(i, true));
    d.listen(card, 'focus', () => select(i, false));
    cards.push(card);
    list.append(card);
  });

  /** Update roving tabindex/selected state; optionally move DOM focus. */
  function select(i: number, focus: boolean): void {
    if (cards.length === 0) return;
    selected = (i + cards.length) % cards.length;
    cards.forEach((c, j) => {
      const on = j === selected;
      c.tabIndex = on ? 0 : -1;
      c.classList.toggle('is-selected', on);
      if (on) c.setAttribute('aria-current', 'true');
      else c.removeAttribute('aria-current');
    });
    const card = cards[selected];
    if (focus && document.activeElement !== card && !card.contains(document.activeElement)) {
      card.focus();
    }
    card.scrollIntoView?.({ block: 'nearest' });
  }

  d.listen<KeyboardEvent>(list, 'keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const onButton = e.target instanceof HTMLButtonElement;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        select(selected + 1, true);
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
        select(selected - 1, true);
        break;
      case 'Home':
        select(0, true);
        break;
      case 'End':
        select(cards.length - 1, true);
        break;
      case 'Enter':
        if (onButton) return; // let the focused button activate natively
        onPick(charts[selected].id, 'play');
        break;
      case 'w':
      case 'W':
        onPick(charts[selected].id, 'watch');
        break;
      default:
        return;
    }
    e.preventDefault();
  });

  const body =
    charts.length > 0
      ? list
      : h('p', { class: 'bp-empty', role: 'status' }, t('songSelect.empty'));

  const screen = h(
    'section',
    { class: 'bp-screen bp-song-select', 'aria-labelledby': 'bp-song-select-h' },
    opts.header ?? null,
    h('h2', { class: 'bp-screen-title', id: 'bp-song-select-h' }, t('songSelect.title')),
    h(
      'p',
      { class: 'bp-hint' },
      t('songSelect.hint'),
    ),
    body,
  );

  const unmount = mountInto(root, screen, d);
  select(selected, false);
  cards[selected]?.focus({ preventScroll: true });
  return unmount;
}

function formatBpm(bpm: number): string {
  return Number.isInteger(bpm) ? String(bpm) : bpm.toFixed(1);
}
