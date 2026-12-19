import { episodeLabels, formatEpisodeTag, type EpisodeContext } from '@mediamanager/app-state/video';
import type { SourceSeasonEntry } from '@mediamanager/plugin-sdk';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEpisodePage, type EpisodePage } from './episode-page';
import { RetryNotice } from './empty-state';
import { PlayerIcon, Icon } from './icon';
import type { LibraryEpisode, LibraryMovie, openLibrarySource } from './library-source';
import { bindRailDrag } from './catalog-rail';
import { centerOnResize, centerScrollItem } from './anchored-panel';
import { CardFlag, CardProgress, watchedPercent } from './card-flag';
import { HoverTitle } from './hover-title';
import { MediaImage } from './media-image';

type Props = {
  current: LibraryMovie;
  initial: EpisodePage;
  source: ReturnType<typeof openLibrarySource>;
  busy: boolean;
  spoilerBlur: boolean;
  select(choice: EpisodeContext & { next: LibraryEpisode }): void;
};

function EpisodePlay({ item, name, busy, play, showTime = true }: {
  item: LibraryEpisode | LibraryMovie; name: string; busy: boolean; play(): void; showTime?: boolean;
}) {
  const t = useMessages();
  const [failed, setFailed] = useState(false);
  const image = !item.spoilerHidden && (item.thumbUrl ?? item.backdropUrl ?? item.posterUrl);
  return <button className="episode-still" aria-label={t('common:play') + ' · ' + name} disabled={busy || item.missing} onClick={play}>
    <MediaImage variant="card" lazy src={image && !failed ? image : undefined} onError={() => setFailed(true)} />
    {!item.missing && <span className="episode-play play-disc"><Icon name="play" size={16} /></span>}
    {showTime && item.duration > 0 && <time dir="ltr">{formatPlaybackTime(item.duration)}</time>}
    <CardProgress percent={watchedPercent(item)} />
  </button>;
}

function seasonChoice(t: ReturnType<typeof useMessages>, value: string, label: string,
  season?: SourceSeasonEntry, count = season?.episodeCount) {
  const total = count === undefined ? undefined : t('library:episodeCount', { count });
  return { value, label, season, subtitle: [season?.year, total].filter(Boolean).join(' · ') };
}

// The drawer gets its final dimensions after mount. Rows scale with its height.
function bindEpisodeList(node: HTMLElement) {
  const drag = bindRailDrag(node, true);
  const stop = centerOnResize(node, () => node.querySelector('li:focus-within') ?? node.querySelector('[aria-current=true]'));
  return () => { stop(); drag.release(); };
}

function Seasons({ items, selected, choose }: {
  items: ReturnType<typeof seasonChoice>[]; selected?: string; choose(value: string): void;
}) {
  const t = useMessages(), list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = list.current!;
    const current = node.querySelector<HTMLButtonElement>('[aria-current=true]');
    current?.focus({ preventScroll: true });
    return bindEpisodeList(node);
  }, []);
  const artwork = items.some(item => item.season?.posterUrl);
  return <div className="season-options" ref={list}>
    <ol aria-label={t('catalog:seasons')}>
      {items.map(item => <li key={item.value}>
        <button aria-current={selected === item.value || undefined} onClick={() => choose(item.value)}>
          {artwork && <span className="season-poster" aria-hidden="true">
            <MediaImage variant="card" lazy src={item.season?.posterUrl} fallback={<Icon name="film" size={18} />} />
            <CardFlag played={item.season?.played} unplayedCount={item.season?.unplayedCount} />
          </span>}
          <span><strong dir="auto">{item.label}</strong>{item.subtitle && <small>{item.subtitle}</small>}</span>
          <Icon name="chevron-right" size={16} />
        </button>
      </li>)}
    </ol>
  </div>;
}

function EpisodeRow({ item, playing, busy, spoilerBlur, play, details }: {
  item: LibraryEpisode; playing: boolean; busy: boolean; spoilerBlur: boolean; play(): void;
  details(trigger: HTMLButtonElement): void;
}) {
  const t = useMessages();
  const { number: code, title } = episodeLabels(item);
  const name = [code, title].filter(Boolean).join(' · ') || item.title;
  const overview = item.spoilerHidden ? '' : item.overview?.trim();
  const split = code && title;
  return <li aria-current={playing || undefined} aria-description={playing ? t('library:nowPlaying') : undefined}>
    <EpisodePlay item={item} name={name} busy={busy} play={play} />
    <button className="episode-text" aria-label={t('home:details') + ' · ' + name}
      onClick={event => details(event.currentTarget)}>
      {split && <small><bdi>{code}</bdi></small>}
      <strong><HoverTitle>{split ? title : name}</HoverTitle>{item.played && <Icon name="check" size={15} />}</strong>
      {item.missing ? <small>{t('library:missing')}</small> : overview &&
        <span dir="auto" className="episode-synopsis" data-spoiler-blurred={spoilerBlur && !item.played || undefined}>
          {overview}</span>}
    </button>
  </li>;
}

function EpisodeDetails({ item, current, source, busy, play, back }: Pick<Props, 'source' | 'current' | 'busy'> & {
  item: LibraryEpisode; play(): void; back(): void;
}) {
  const t = useMessages();
  const button = useRef<HTMLButtonElement>(null), body = useRef<HTMLDivElement>(null);
  const [extra, setExtra] = useState<LibraryMovie>();
  const [failed, fail] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    button.current?.focus({ preventScroll: true });
    return bindRailDrag(body.current!, true).release;
  }, []);
  const load = !item.missing && (item.spoilerHidden ? reveal : !item.overview);
  useEffect(() => {
    if (!load) return;
    let active = true;
    fail(false);
    void source.episodes.details(item.id, undefined, current.slotId, reveal)
      .then(detail => { if (active) setExtra(detail); })
      .catch(() => { if (active) fail(true); });
    return () => { active = false; };
  }, [source, current.slotId, item.id, reveal, load, attempt]);
  const detail = extra ?? item;
  const code = formatEpisodeTag(item);
  const series = item.seriesName || current.seriesName;
  const title = detail.spoilerHidden ? series || t('home:details') : detail.title;
  const progress = item.played ? t('library:watched') : item.duration > item.position && item.position > 0
    ? t('library:remaining', { time: formatPlaybackTime(item.duration - item.position) }) : '';
  return <>
    <div className="episode-back">
      <button ref={button} className="panel-button" aria-label={t('library:backToEpisodes')} onClick={back}>
        <PlayerIcon name="back" size={21} />
      </button>
    </div>
    <div className="episode-details" ref={body} tabIndex={0}>
      <div className="episode-content">
        <EpisodePlay item={detail} name={title} busy={busy} play={play} showTime={false} />
        <div className="episode-overview">
          <h2><bdi>{code || t('home:details')}</bdi>
            {detail.duration > 0 && <time>{formatPlaybackTime(detail.duration)}</time>}
            {progress && <span>{progress}</span>}
          </h2>
          <h3 dir="auto">{title}</h3>
          {item.missing && <p>{t('library:missing')}</p>}
          {detail.spoilerHidden && !reveal && <button onClick={() => setReveal(true)}>{t('library:showSpoiler')}</button>}
          {failed ? <p role="alert">{t('library:requestError')} <button onClick={() => retry(attempt + 1)}>{t('common:retry')}</button></p>
            : load && !extra ? <p role="status">{t('library:loading')}</p>
            : !detail.spoilerHidden && detail.overview && <p dir="auto">{detail.overview}</p>}
        </div>
      </div>
    </div>
  </>;
}

export function PlayerEpisodes({ current, initial, source, busy, spoilerBlur, select }: Props) {
  const t = useMessages();
  const origin = initial.value;
  const [season, setSeason] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const [detail, showDetail] = useState<LibraryEpisode>();
  const [atSeasons, showSeasons] = useState(false);
  const backButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const seasonScroll = useRef<{ top: number; index: number }>(undefined);
  const previous = useRef<{ trigger: HTMLButtonElement; scroll: number } | null>(null);

  const readSeason = useMemo(() => {
    if (!origin?.seasonId || season === undefined || season === origin.seasonId) return;
    return async () => ({ detail: origin.detail, seasonId: season,
      episodes: await source.episodes.seasonEpisodes(origin.detail.id, season, current.slotId) });
  }, [origin, season, source, current.slotId]);
  const other = useEpisodePage(readSeason);
  const { value: page, failed, retry, pending } = readSeason ? other : initial;

  // Some libraries return all seasons in one ordered list. Filter for display
  // only, keeping that original order for Next and autoplay.
  const flat = origin?.seasonId === undefined;
  const numberOf = (item: LibraryEpisode) => String(item.seasonNumber ?? '');
  const counts = new Map<string, number>();
  if (flat) for (const item of origin?.episodes ?? []) {
    const key = numberOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const seasons = flat ? [...counts].map(([value, count]) => {
    const season = value === '' ? undefined : origin?.detail.seasons.find(item => item.number === Number(value));
    const label = season?.name || (value === '' ? t('library:episodes') : value === '0' ? t('library:special') :
      t('library:seasonNumber', { number: Number(value) }));
    return seasonChoice(t, value, label, season, count);
  }) : origin.detail.seasons.map(item => seasonChoice(t, item.id, item.name, item, item.episodeCount ??
    (item.id === origin.seasonId ? origin.episodes.length : item.id === page?.seasonId ? page.episodes.length : undefined)));
  const currentEntry = origin?.episodes.find(item => item.id === current.id);
  const selected = season ?? origin?.seasonId ?? (currentEntry && numberOf(currentEntry)) ?? seasons[0]?.value;
  const rows = flat && seasons.length > 1 ? page?.episodes.filter(item => numberOf(item) === selected) : page?.episodes;
  const selectedSeason = seasons.find(item => item.value === selected);
  const multiple = seasons.length > 1;
  function toSeasons() {
    const node = list.current;
    if (node) seasonScroll.current = { top: node.scrollTop,
      index: [...node.querySelectorAll('button')].findIndex(item => item === node.ownerDocument.activeElement) };
    showSeasons(true);
  }
  function chooseSeason(value: string) {
    if (value !== selected) {
      seasonScroll.current = undefined;
      setSeason(value);
    }
    showSeasons(false);
  }
  const backToList = () => showDetail(undefined);
  useBackAction('modal', detail ? backToList : multiple && !atSeasons ? toSeasons : undefined, detail && multiple ? 2 : 1);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node || detail || atSeasons) return;
    const stop = bindEpisodeList(node);
    if (previous.current) {
      node.scrollTop = previous.current.scroll;
      const { trigger } = previous.current;
      trigger.focus({ preventScroll: true });
      const row = trigger.getBoundingClientRect(), viewport = node.getBoundingClientRect();
      if (row.top < viewport.top || row.bottom > viewport.bottom) centerScrollItem(node, trigger);
      previous.current = null;
    } else if (seasonScroll.current) {
      const { top, index } = seasonScroll.current;
      node.scrollTop = top;
      const trigger = node.querySelectorAll('button')[index];
      const box = trigger?.getBoundingClientRect(), viewport = node.getBoundingClientRect();
      (box && box.top >= viewport.top && box.bottom <= viewport.bottom ? trigger : backButton.current)?.focus({ preventScroll: true });
      seasonScroll.current = undefined;
    } else if (!node.querySelector('[aria-current=true]')) node.scrollTop = 0;
    return stop;
  }, [page, selected, detail, atSeasons]);
  useLayoutEffect(() => {
    if (atSeasons || detail || list.current?.contains(document.activeElement) ||
      !failed && backButton.current === document.activeElement) return;
    const current = list.current?.querySelector<HTMLButtonElement>('[aria-current] .episode-text');
    (retryButton.current ?? current ?? backButton.current ?? list.current?.querySelector<HTMLButtonElement>('button:enabled'))?.focus({ preventScroll: true });
  }, [atSeasons, failed, page, detail]);
  return <>
    {detail && page && <EpisodeDetails item={detail} current={current} source={source} busy={busy}
      play={() => select({ ...page, next: detail })} back={backToList} />}
    {!detail && <div className="episode-heading">
      {!atSeasons && multiple && <button className="panel-button" ref={backButton}
        aria-label={t('library:guideBack')} aria-description={t('catalog:seasons')} onClick={toSeasons}>
        <PlayerIcon name="back" size={21} />
      </button>}
      <h2 dir="auto">{(atSeasons ? origin?.detail.title : selectedSeason?.label) || t('player:selectEpisode')}</h2>
      {atSeasons ? <span>{t('library:seasonCount', { count: seasons.length })}</span> :
        rows && <span>{t('library:episodeCount', { count: rows.length })}</span>}
    </div>}
    {atSeasons ? <Seasons items={seasons} selected={selected} choose={chooseSeason} />
      : failed ? <RetryNotice ref={retryButton} message={t('library:requestError')} retry={retry} pending={pending} />
      : !rows || !page ? <p role="status">{t('library:loading')}</p>
      : rows.length === 0 ? <p>{t('library:noEpisodes')}</p>
      : <div hidden={!!detail} ref={list} className="episode-options"><ol>
        {rows.map(item => <EpisodeRow key={item.id} item={item} playing={item.id === current.id}
          busy={busy} spoilerBlur={spoilerBlur} play={() => select({ ...page, next: item })}
          details={trigger => {
            previous.current = { trigger, scroll: list.current!.scrollTop };
            showDetail(item);
          }} />)}
      </ol></div>}
  </>;
}
