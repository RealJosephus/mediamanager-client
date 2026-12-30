import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { EpisodeScreen, useEpisodeScreen } from './video-fullscreen';
import { preparePlaybackAudio } from './browser-levels';
import { loadPlaybackDecoder } from './file-player';
import { browserDecoderAvailable } from './playback-probe';
import { cardIcon, type LibraryHome } from '@mediamanager/app-state/home';
import { chapterName, resumeChapterIndex } from '@mediamanager/app-state/timeline';
import { deviceTrackPreferences, useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { formatMeasurement, formatNumber, formatPlaybackTime } from '@mediamanager/i18n';
import { displayTrack, editionFor, episodeLabels, episodeSeasons, formatEpisodeTag, finishTime, mediaBadges, mediaFacts, mediaTrackGroups, remainingTime, resolveVideoStep, resumeAt, seasonFacts, seasonHeading, useExtra,
  missingEpisodeLabel, trailerLinks, useCredits, useMissingEpisodes, videoParts, videoPlan, videoStartFailure, workTerms, type VideoItem, type EpisodeContext, type Preselection, type VideoStep, type WorkSelection } from '@mediamanager/app-state/video';
import type { SourceCatalogDetail, SourceDisplaySettings, SourceMediaCard, SourceSeasonEntry, SourceVideoArtwork, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, openLibrarySource } from './library-source';
import { CatalogRail, revealRailItem } from './catalog-rail';
import { BrowseCard, useCatalogPending } from './catalog-card';
import { focusAndReveal, moveInGrid } from './gamepad-navigation';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { AnchoredPopover, ChoiceMenu, useCenteredCurrentFocus } from './selection-controls';
import { CardFlag, CardProgress, watchedPercent } from './card-flag';
import { HoverTitle } from './hover-title';
import { MediaProgress } from './media-progress';
import { MediaImage, type MediaImageVariant } from './media-image';
import { Confirmation, Modal, useModal } from './modal';
import { useDevicePreferences } from './device-preferences';
import { CatalogNotice, RetryNotice } from './empty-state';
import type { EpisodePage } from './episode-page';
import { Icon } from './icon';
import { PlaybackStart } from './playback-buttons';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import './video-detail.css';

type Source = ReturnType<typeof openLibrarySource>;
type Open = (card: SourceMediaCard, button: HTMLButtonElement, signal?: AbortSignal) => void;
type DetailPosition = { top: number; entry: string; offsets?: Map<string, number> };
type DetailRows = Map<SourceVideoExtra, NonNullable<CreditPage['snapshot']>>;
export type WorkVisit = WorkSelection & {
  category?: CreditKind; show?: SourceMediaCard; positions?: Map<number, DetailPosition>;
  episodes?: CreditPage['snapshot'];
};
type WorkActions = {
  busy: boolean; error?: string; clearError(): void;
  select(visit?: WorkVisit): void; remember(visit: WorkVisit): void;
};
const WorkNavigation = createContext<(WorkActions & { rows: DetailRows; visit?: WorkVisit }) | null>(null);
export const VideoPreferences = createContext<LibraryHome['videoPrefs'] | null>(null);

function detailRails(scroll: HTMLElement) {
  return Array.from(scroll.querySelectorAll<HTMLElement>('[data-detail-row] .rail-track'),
    rail => [rail.closest<HTMLElement>('[data-detail-row]')!.dataset.detailRow!, rail] as const);
}

function restorePosition(scroll: HTMLElement, saved: DetailPosition | undefined, fallback?: HTMLElement | null, header?: HTMLElement | null) {
  const target = saved && Array.from(scroll.querySelectorAll<HTMLButtonElement>('button:enabled'))
    .find(button => button.closest<HTMLElement>('[data-detail-entry]')?.dataset.detailEntry === saved.entry && button.getClientRects().length);
  scroll.scrollTop = target ? saved.top : 0;
  if (saved?.offsets) for (const [name, rail] of detailRails(scroll)) rail.scrollLeft = saved.offsets.get(name) ?? 0;
  (target ?? fallback)?.focus({ preventScroll: true });
  if (target) {
    const rail = target.closest<HTMLElement>('.rail-track');
    if (rail) revealRailItem(rail, target);
    const row = target.getBoundingClientRect(), view = scroll.getBoundingClientRect();
    if (row.top < (header?.getBoundingClientRect().bottom ?? view.top) || row.bottom > view.bottom) {
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }
  return target;
}

export function DetailSheet({ children, name, tools, busy, suspended, error, retry, clearError, depth, dismiss, cancelRead, item, series, season, sourceFailure }: {
  error?: string; retry?(): void; clearError(): void; suspended?: boolean;
  sourceFailure?: { names: string; retry(): void };
  item?: LibraryMovie | SourceCatalogDetail; series?: LibrarySeries | SourceCatalogDetail; season?: SourceSeasonEntry;
  depth: number; children: ReactNode; name: string; tools: ReactNode; busy: boolean; dismiss(): void | Promise<void>; cancelRead(): void;
}) {
  const t = useMessages(), panel = useRef<HTMLDialogElement>(null);
  const art = useRef<HTMLDivElement>(null);
  const outside = useRef(false);
  function syncScroll(scroll: HTMLElement) {
    const top = Math.max(0, scroll.scrollTop);
    scroll.toggleAttribute('data-scrolled', top > 8);
    // Keep the backdrop under the native scrollbar, moving with the page on scroll and Back.
    art.current?.style.setProperty('--art-offset', -top + 'px');
  }
  // The season button navigates within this sheet. Native Back dismisses it
  // just like tapping the backdrop, even when the episode fills the screen.
  const screen = useEpisodeScreen(dismiss);
  const blocked = busy || screen.stopping;
  useModal(panel, undefined, !suspended, 'detail', depth, screen.dismiss);
  const [positions] = useState(() => new Map<number, DetailPosition & { work?: WorkVisit; rows?: DetailRows }>());
  const rows = useMemo<DetailRows>(() => positions.get(depth)?.rows ?? new Map(), [positions, depth]);
  const [selection, setSelection] = useState<{ depth: number; work: WorkVisit }>();
  const visit = selection?.depth === depth ? selection.work : undefined;
  function select(work?: WorkVisit) {
    if (work && error) clearError();
    setSelection(work && { depth, work });
  }
  function remember(work: WorkVisit) {
    const saved = positions.get(depth);
    if (saved) saved.work = work;
  }
  const seasonPage = !item ? season?.id : undefined;
  const episode = item && 'type' in item && item.type === 'episode' && (series || item.seriesId) ? item.id : undefined;
  const notice = useRef<HTMLButtonElement>(null);
  const recovering = useRef(false);
  const [retrying, setRetrying] = useState<string>();
  const issue = busy ? retrying : error;
  useLayoutEffect(() => {
    if (!busy) setRetrying(undefined);
    if (error && !suspended) notice.current?.focus({ preventScroll: true });
  }, [busy, error, suspended]);
  useLayoutEffect(() => {
    if (busy || suspended || !recovering.current) return;
    recovering.current = false;
    if (error || sourceFailure) notice.current?.focus();
    else {
      const sheet = panel.current;
      (sheet?.querySelector<HTMLElement>('[data-playable-source] button') ??
        sheet?.querySelector<HTMLElement>('h1') ?? sheet?.querySelector<HTMLElement>('.detail-back'))?.focus();
    }
  }, [busy, error, sourceFailure, suspended]);
  useLayoutEffect(() => {
    const scroll = screen.host.current;
    if (!scroll || suspended) return;
    const saved = positions.get(depth);
    for (const key of positions.keys()) if (key >= depth) positions.delete(key);
    const target = restorePosition(scroll, saved, scroll.querySelector('h1'), scroll.querySelector<HTMLElement>('.library-detail-actions'));
    // Reopening a works dialog skips the original click. Keep its anchor for the next selection.
    if (target && saved?.work) positions.set(depth, { ...saved, work: undefined });
    setSelection(target && saved?.work ? { depth, work: saved.work } : undefined);
    syncScroll(scroll);
  }, [depth, seasonPage, screen.host, positions, suspended]);
  // Switching a season or advancing an episode replaces the detail in place.
  // Update both parents, keeping their scroll positions while the row is still visible.
  useLayoutEffect(() => {
    function rememberParent(level: number, entry: string) {
      const saved = positions.get(level);
      if (saved?.entry !== entry) positions.set(level, { ...saved, entry, top: saved?.top ?? 0 });
    }
    if (episode) rememberParent(depth - 1, episode);
    if (season) rememberParent(depth - (episode ? 2 : 1), season.id);
  }, [depth, episode, season, positions]);
  function back() {
    const node = panel.current;
    if (!node || screen.stopping) return;
    if (busy) { cancelRead(); return; }
    node.querySelector<HTMLButtonElement>('.detail-back')?.click();
  }
  const backdrop = <DetailBackdrop item={item ?? season ?? series} series={series} season={season} />;
  return <dialog ref={panel} className="detail-sheet media-sheet" data-series={!!series || (item && 'type' in item && item.type === 'episode') || undefined}
    aria-label={name} aria-busy={blocked} onCancel={event => {
    event.preventDefault();
    if (!document.fullscreenElement) back();
  }} onPointerDown={event => {
    outside.current = event.button === 0 && event.target === event.currentTarget;
  }} onClick={event => {
    if (outside.current && event.target === event.currentTarget) void screen.dismiss();
    outside.current = false;
  }}>
    {!screen.active && <div className="sheet-handle" data-handle="" aria-hidden="true" />}
    <div className="detail-art" ref={art} aria-hidden="true">
      {screen.opening ? createPortal(backdrop, screen.opening) : backdrop}
    </div>
    <div ref={screen.host} className="detail-scroll" data-episode-full={screen.active || undefined} onClickCapture={event => {
      if ((event.target as Element).closest('dialog') !== panel.current) return;
      const node = (event.target as Element).closest<HTMLElement>('[data-detail-entry]');
      if (node?.dataset.detailEntry) positions.set(depth, { entry: node.dataset.detailEntry, top: event.currentTarget.scrollTop,
        offsets: new Map(detailRails(event.currentTarget).map(([name, rail]) => [name, rail.scrollLeft])), rows });
    }} onScroll={({ currentTarget }) => {
      syncScroll(currentTarget);
    }}>
      <div className="detail-tools">{tools}</div>
      <EpisodeScreen.Provider value={screen}>
        <WorkNavigation.Provider value={{ rows, visit, select, remember, busy, error, clearError }}>{children}</WorkNavigation.Provider>
      </EpisodeScreen.Provider>
      {!visit && !issue && sourceFailure && !screen.active && <RetryNotice ref={notice} pending={busy}
        message={t('library:sourceUnavailable', { names: sourceFailure.names })} retry={() => {
          recovering.current = true;
          sourceFailure.retry();
        }} />}
      {!visit && busy && !issue && !sourceFailure && <p role="status">{t('library:loading')}</p>}
      {!visit && issue && (busy || retry
        ? <RetryNotice ref={notice} message={issue} pending={busy} retry={() => {
          setRetrying(issue);
          retry?.();
        }} />
        : <CatalogNotice role="alert" message={issue}>
          <button type="button" className="secondary" ref={notice} onClick={() => {
            clearError();
            panel.current?.querySelector<HTMLButtonElement>('.detail-back')?.focus({ preventScroll: true });
          }}>{t('common:close')}</button>
        </CatalogNotice>)}
    </div>
  </dialog>;
}

function Artwork({ url, alt = '', className, frameClassName, variant = 'card', fallback, lazy }: {
  url?: string; alt?: string; className?: string; frameClassName?: string; variant?: MediaImageVariant; fallback?: ReactNode; lazy?: boolean;
}) {
  return <MediaImage src={url} alt={alt} className={className} frameClassName={frameClassName} variant={variant} lazy={lazy} fallback={fallback} />;
}

function DetailBackdrop({ item, season, series }: {
  item?: SourceVideoArtwork; season?: SourceSeasonEntry; series?: SourceVideoArtwork;
}) {
  if (!item) return null;
  // An episode may inherit the show's image even when the season has its own.
  const inherited = item.backdropUrl === series?.backdropUrl || item.backdropUrl === series?.thumbUrl;
  const posters = [item.posterUrl, season?.posterUrl, series?.posterUrl];
  const thumbs = [item.thumbUrl, season?.thumbUrl, series?.thumbUrl].filter(url => !posters.includes(url));
  const candidates = [inherited ? undefined : item.backdropUrl, season?.backdropUrl, series?.backdropUrl, item.backdropUrl, ...thumbs];
  const urls = [...new Set(candidates.filter((url): url is string => !!url))];
  return urls.reduceRight<ReactNode>((fallback, url) =>
    <Artwork key={url} url={url} variant="backdrop" className="detail-backdrop" fallback={fallback} />, null);
}

export function Summary({ item, locale, hourCycle = 'auto', heading, settings, context, children, playing, playback }: {
  playback?: { action: ReactNode; options: ReactNode; icons: ReactNode; audioIndex?: number };
  playing?: boolean;
  item: VideoItem; locale: string; hourCycle?: 'auto' | 'h23' | 'h12';
  heading: RefObject<HTMLHeadingElement | null>; settings?: SourceDisplaySettings; context?: ReactNode; children?: ReactNode;
}) {
  const prefs = useContext(VideoPreferences)!, t = useMessages();
  const [now, refresh] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => refresh(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const movie = 'versions' in item ? item : undefined;
  const duration = 'duration' in item && item.duration > 0 ? formatPlaybackTime(item.duration) : undefined;
  const remaining = movie && remainingTime(movie);
  const ends = movie && prefs.showFinish.value === 'true' ? finishTime(movie.duration, movie.position, locale, now, hourCycle) : undefined;
  const seasons = 'seasons' in item ? item.seasons : undefined;
  const seasonCount = seasons?.filter(row => row.number !== 0).length;
  const info = [item.year, seasonCount ? t('library:seasonCount', { count: seasonCount }) : undefined,
    'episodeCount' in item && item.episodeCount ? t('library:episodeCount', { count: item.episodeCount }) : undefined,
    duration, item.contentRating].filter(Boolean);
  const rating = item.communityRating ? formatMeasurement(item.communityRating, locale, 1) : undefined;
  const badges = movie ? mediaBadges(editionFor(movie), playback?.audioIndex) : [];
  const episode = 'type' in item && item.type === 'episode';
  const poster = prefs.poster.value === 'true' ? item.posterUrl : undefined;
  const groups = useMemo(() => workTerms(item), [item]);
  const episodeStart = episode && !playing && !movie?.missing && playback?.action;
  const headingAndControls = <>
    <header className="detail-title">
      <div className="detail-title-main">
        {context && <p className="library-context" dir="auto">{context}</p>}
        <h1 ref={heading} tabIndex={-1} lang={'titleLanguage' in item ? item.titleLanguage : undefined} dir="auto">
          <Artwork url={settings?.logoAsTitle ? item.logoUrl : undefined} variant="logo" alt={item.title} fallback={item.title} />
        </h1>
        {!!(info.length || rating || badges.length) && <div className="detail-meta">
          {!!(info.length || rating) && <div className="detail-facts">
            {info.map((value, i) => <bdi key={i}>{value}</bdi>)}
            {rating && <bdi className="detail-rating"><span aria-hidden="true">★</span>
              <span className="sr-only">{t('catalog:rating')} </span>{rating}</bdi>}
          </div>}
          {!!badges.length && <div className="technical-badges">
            {badges.map(badge => <bdi key={badge} className="mm-spec-tag">{badge}</bdi>)}
          </div>}
        </div>}
      </div>
      {movie && (remaining || ends || movie.positionKnown === false) && <div className="detail-progress">
        {remaining && <><MediaProgress value={movie.position ?? 0} total={movie.duration} label={remaining} /><span>{remaining}</span></>}
        {movie.positionKnown === false && <span>{t('library:progressUnknown')}</span>}
        {ends && <span className="detail-end-time"><Icon name="clock" size={14} />{t('library:endsAt', { time: ends })}</span>}
      </div>}
    </header>
    {playback && <div className="detail-controls">
      {episodeStart ? <>{playback.options}{playback.icons}</> : <>
        {playback.action}
        {playing && item.overview && <h2 className="playing-synopsis-heading">{t('library:synopsis')}</h2>}
        {playback.icons}
        {playback.options}
      </>}
    </div>}
  </>;
  return <div className="detail-summary">
    <Artwork url={poster} variant="card" frameClassName={episode ? 'detail-poster-frame episode-artwork' : 'detail-poster-frame'}
      className="detail-poster" />
    <div className="detail-body">
      {episodeStart ? <><div className="episode-info">{headingAndControls}</div>{episodeStart}</> : headingAndControls}
      {children}
      <Synopsis text={item.overview} language={'overviewLanguage' in item ? item.overviewLanguage : undefined} />
      {!!groups.length && <dl className="detail-credits" onKeyDown={moveInGrid}>
        {groups.map(group => <TermGroup key={item.id + ':' + group.kind} group={group} />)}
      </dl>}
    </div>
  </div>;
}

function TermGroup({ group: { kind, label, terms } }: { group: ReturnType<typeof workTerms>[number] }) {
  const works = useContext(WorkNavigation), t = useMessages();
  const list = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(terms.length);
  useLayoutEffect(() => {
    const node = list.current!;
    const items = Array.from(node.querySelectorAll<HTMLElement>(':scope > :not(.term-toggle)'));
    // Keep short groups intact. Measure whole chips, including localized labels, at the current width.
    const measure = () => {
      if (!node.clientWidth) return;
      node.toggleAttribute('data-measuring', true);
      const gap = parseFloat(getComputedStyle(node).columnGap);
      const width = node.clientWidth;
      const reserve = parseFloat(getComputedStyle(node).fontSize) * 5;
      let used = 0, lines = 1, fit = 0;
      for (const item of items) {
        const size = item.getBoundingClientRect().width;
        if (used && used + gap + size > width + .5) { lines++; used = 0; }
        used += (used ? gap : 0) + size;
        if (lines === 1 && used + gap + reserve <= width) fit++;
        if (lines > 2) break;
      }
      node.removeAttribute('data-measuring');
      const count = lines > 2 ? Math.max(1, fit) : items.length;
      if (items.slice(count).includes(document.activeElement as HTMLElement)) setExpanded(true);
      setLimit(count);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [terms]);
  const remaining = terms.length - limit;
  return <div>
    <dt>{t(label)}</dt>
    <dd ref={list} className={'detail-' + kind + 's'}>
      {terms.map(({ term, available }, i) => works && available ?
        <button type="button" className="detail-term" key={term.name} data-detail-entry={kind + ':' + term.name}
          data-folded={!expanded && i >= limit || undefined} aria-haspopup="dialog" aria-description={t(label)}
          onClick={() => works.select({ term })}><bdi>{term.name}</bdi></button>
        : <bdi key={term.name} data-folded={!expanded && i >= limit || undefined}>{term.name}</bdi>)}
      {remaining > 0 && <button type="button" className="term-toggle" aria-expanded={expanded}
        aria-label={t(expanded ? 'library:lessText' : 'workspace:more') + ' ' + t(label)}
        onClick={event => {
          const button = event.currentTarget;
          setExpanded(!expanded);
          if (expanded) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
        }}>
        {expanded ? t('library:lessText') : <bdi dir="ltr">+{remaining}</bdi>}
        <Icon name={expanded ? 'up' : 'down'} size={15} />
      </button>}
    </dd>
  </div>;
}

function Synopsis({ text, language, expansion }: { text: string; language?: string; expansion?: ReturnType<typeof useCredits>['biography'] }) {
  const t = useMessages(), paragraph = useRef<HTMLParagraphElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const local = useState(false), [expanded, expand] = expansion ?? local;
  useLayoutEffect(() => {
    const node = paragraph.current, button = toggle.current;
    if (!node || !button || expanded) return;
    // Settle the heading height before the parent restores the season's scroll position.
    const measure = () => { button.hidden = node.scrollHeight <= node.clientHeight + 1; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);
  return text ? <div className="detail-synopsis"><p ref={paragraph} lang={language} className={expanded ? '' : 'clamped'} dir="auto">{text}</p>
    <button ref={toggle} aria-expanded={expanded} onClick={event => {
      const button = event.currentTarget;
      expand(!expanded);
      if (expanded) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
    }}>{t(expanded ? 'library:lessText' : 'library:moreText')}<Icon name={expanded ? 'up' : 'down'} size={15} /></button>
  </div> : null;
}

export function Seasons({ title, seasons, poster, busy, select }: {
  title: string; seasons: readonly SourceSeasonEntry[]; poster?: string; busy?: boolean; select(id: string): void;
}) {
  const t = useMessages();
  if (!seasons.length) return <p>{t('library:noEpisodes')}</p>;
  return <section className="extra-row season-grid">
    <h2>{t('catalog:seasons')}</h2>
    <div className="season-cards" onKeyDown={moveInGrid}>{seasons.map(season => {
      const { text } = seasonHeading(season, title);
      const facts = seasonFacts(season);
      return <button key={season.id} className="season-card" type="button" disabled={busy}
        data-detail-entry={season.id} onClick={() => select(season.id)}>
        <span className="season-art">
          <Artwork lazy url={season.posterUrl ?? poster ?? season.thumbUrl} fallback={<Icon name="tv" size={28} />} />
          <CardFlag played={season.played} unplayedCount={season.unplayedCount} />
        </span>
        <span className="season-label">
          <HoverTitle>{text}</HoverTitle>
          {facts && <small>{facts}</small>}
          {season.overview && <span aria-hidden="true" className="clamped" dir="auto">{season.overview}</span>}
        </span>
        <Icon name="chevron-right" size={18} />
      </button>;
    })}</div>
  </section>;
}

export function MissingEpisodes({ source, series, season, locale }: {
  source: Source; series: LibrarySeries; season?: SourceSeasonEntry; locale?: string;
}) {
  const t = useMessages(), page = useMissingEpisodes(source.episodes, series, season);
  const heading = useRef<HTMLButtonElement>(null);
  const navigate = (move: () => void) => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: 'nearest' });
    move();
  };
  return <section className="missing-episodes">
    <div className="missing-controls">
      <button type="button" className="detail-term" ref={heading} aria-expanded={page.visible} onClick={page.toggle}>
        {t('library:missingEpisodes')}<Icon name={page.visible ? 'up' : 'down'} size={16} />
      </button>
      {page.visible && <>
        {page.canSelectSeason && <button type="button" className="detail-term" aria-pressed={page.seasonOnly}
          onClick={page.toggleSeason}>{t('library:thisSeasonOnly')}</button>}
        {!page.specialsOnly && <button type="button" className="detail-term" aria-pressed={page.specials}
          onClick={page.toggleSpecials}>{t('library:includeSpecials')}</button>}
        <button type="button" className="detail-term" aria-pressed={page.upcoming}
          onClick={page.toggleUpcoming}>{t('library:includeUpcoming')}</button>
      </>}
    </div>
    {page.visible && <div aria-live="polite" aria-busy={page.busy}>
      {page.busy ? <p>{t('library:loading')}</p> : page.failed ?
        <RetryNotice message={t('library:requestError')} retry={page.retry} pending={false} /> :
        !page.entries.length ? <p>{t('library:noMissingEpisodes')}</p> :
        <ul>{page.entries.map((row, index) => <li key={index}>
          {row.thumbUrl && !row.spoilerHidden && <img loading="lazy" src={row.thumbUrl} alt="" />}
          <div><strong dir="auto">{missingEpisodeLabel(row, locale)}</strong>
            {row.overview && !row.spoilerHidden && <Synopsis key={row.overview} text={row.overview} />}</div>
        </li>)}</ul>}
      {!page.busy && <div className="missing-controls">
        {page.previous && <button type="button" className="secondary" onClick={() => navigate(page.previous!)}>{t('home:previous')}</button>}
        {page.next && <button type="button" className="secondary" onClick={() => navigate(page.next!)}>{t('home:next')}</button>}
      </div>}
    </div>}
  </section>;
}

export function SeasonHeading({ series, season, count, heading, children }: {
  series: LibrarySeries | SourceCatalogDetail; season: SourceSeasonEntry; count?: number; heading: RefObject<HTMLHeadingElement | null>; children?: ReactNode;
}) {
  const { label, caption } = seasonHeading(season, series.title);
  const facts = seasonFacts(season, count);
  return <header className="detail-summary season-heading">
    <span className="season-art">
      <Artwork url={season.posterUrl ?? series.posterUrl ?? season.thumbUrl} fallback={<Icon name="tv" size={28} />} />
    </span>
    <div className="detail-title">
      <h1 tabIndex={-1} ref={heading}><bdi>{label}</bdi></h1>
      {caption && <bdi>{caption}</bdi>}
      <div className="detail-facts">{facts && <small>{facts}</small>}{children}</div>
    </div>
    {season.overview && <Synopsis text={season.overview} />}
  </header>;
}

export function Episode({ entry, season, busy, spoilerBlur = false, open, reveal }: {
  entry: LibraryEpisode; season?: number; busy: boolean; spoilerBlur?: boolean; open?(trigger: HTMLButtonElement): void;
  reveal?(signal: AbortSignal): Promise<LibraryMovie>;
}) {
  const t = useMessages(), [visible, show] = useState<LibraryMovie>();
  const revealRequest = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => revealRequest.current?.abort(), [entry.id]);
  const [unblurred, setUnblurred] = useState(false);
  const [expanded, expand] = useState(false);
  const [error, fail] = useState(false), [pending, load] = useState(false);
  const row = visible ?? entry;
  const { number: code, title } = episodeLabels(row);
  const prefix = entry.seasonNumber === 0 && season !== 0 ? t('library:special') : '';
  const name = [prefix, code, title].filter(Boolean).join(' ') || t('home:details');
  const time = !entry.missing && entry.duration > 0 ? formatPlaybackTime(entry.duration) : '';
  const shouldBlurSynopsis = spoilerBlur && !unblurred && !entry.played && !entry.spoilerHidden && Boolean(row.overview);
  const synopsis = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const interactive = !!open || clipped || shouldBlurSynopsis;
  const Row = interactive ? 'button' : 'div';
  useLayoutEffect(() => {
    const text = synopsis.current;
    if (open || expanded || !text) return;
    const measure = () => setClipped(text.scrollHeight > text.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    measure();
    return () => observer.disconnect();
  }, [open, expanded, row.overview, interactive]);
  return <li className="detail-episode" data-played={entry.played || undefined}>
    <Row className="episode-link" data-detail-entry={open ? entry.id : undefined} disabled={interactive && (busy || entry.missing)}
      aria-description={entry.played ? t('catalog:played') : undefined}
      aria-label={[name, entry.missing ? t('library:missing') : time].filter(Boolean).join(' ')}
      aria-expanded={clipped ? expanded : undefined}
      onClick={interactive ? event => {
        if (open) open(event.currentTarget as HTMLButtonElement);
        else { setUnblurred(true); if (clipped) expand(!expanded); }
      } : undefined}>
      <span className="episode-image"><Artwork lazy url={row.thumbUrl ?? row.posterUrl} fallback={<Icon name="film" />} />
        {time && <time dir="ltr">{time}</time>}
        <CardProgress percent={watchedPercent(entry)} /></span>
      <span className="episode-body"><strong dir="auto">{name}</strong> {entry.played && <Icon name="check" size={16} />}
        {entry.missing && <small>{t('library:missing')}</small>}
        {clipped && <Icon name="down" size={16} />}
        {row.overview && <span ref={synopsis}
          className={expanded ? 'episode-synopsis' : 'clamped episode-synopsis'}
          data-spoiler-blurred={shouldBlurSynopsis ? 'true' : undefined}
          title={shouldBlurSynopsis ? t('home:clickToReveal') : undefined}
          onClick={shouldBlurSynopsis ? event => {
            event.preventDefault();
            event.stopPropagation();
            setUnblurred(true);
          } : undefined}
          dir="auto"
        >{row.overview}</span>}</span>
    </Row>
    {entry.spoilerHidden && reveal && <button className="secondary" disabled={busy || pending} onClick={() => {
      if (visible) { show(undefined); return; }
      load(true); fail(false);
      const request = new AbortController();
      revealRequest.current = request;
      void reveal(request.signal).then(result => { if (!request.signal.aborted) show(result); },
        () => { if (!request.signal.aborted) fail(true); }).finally(() => {
        if (revealRequest.current === request) revealRequest.current = undefined;
        if (!request.signal.aborted) load(false);
      });
    }}>{t(visible ? 'library:hideSpoiler' : 'library:showSpoiler')}</button>}
    {error && <p role="alert">{t('library:requestError')}</p>}
  </li>;
}

type Person = NonNullable<SourceCatalogDetail['people']>[number];

function creditRole(t: ReturnType<typeof useMessages>, role?: string) {
  const voice = role?.trim().match(/^(.+?)\s*\(voice\)$/i);
  if (voice) return voice[1] + ' · ' + t('library:castVoice');
  switch (role?.trim().toLowerCase()) {
    case 'actor': return t('library:castActor');
    case 'director': return t('library:castDirector');
    case 'writer': return t('library:castWriter');
    case 'producer': return t('library:castProducer');
    case 'voice': case 'voiceactor': return t('library:castVoice');
    case 'gueststar': return t('library:castGuest');
    case 'composer': return t('library:castComposer');
    default: return role;
  }
}

export function CastList({ people, select }: { people?: readonly Person[]; select?(person: Person): void }) {
  const t = useMessages();
  if (!people?.length) return null;
  return <section className="extra-row cast" data-detail-row="cast"><h2>{t('library:people')}</h2><CatalogRail count={people.length}>
    {people.map((entry, index) => {
      const role = creditRole(t, entry.role);
      const person = <><span className="cast-avatar"><Artwork lazy variant="avatar" url={entry.imageUrl} fallback={<Icon name="user" size={28} />} /></span>
        <HoverTitle>{entry.name}</HoverTitle>{role && <HoverTitle as="small">{role}</HoverTitle>}</>;
      return select ? <button aria-haspopup="dialog" data-detail-entry={'person:' + entry.id} onClick={() => select(entry)} key={index}>{person}</button> : <div key={index}>{person}</div>;
    })}
  </CatalogRail></section>;
}

export function TrailerLinks({ trailers }: { trailers: SourceCatalogDetail['remoteTrailers'] }) {
  const t = useMessages();
  const links = trailerLinks(trailers, t('library:externalTrailer'));
  if (!links.length) return null;
  return <section className="trailer-links">
    <h2>{t('library:trailers')}</h2>
    {links.map(entry => <a key={entry.url} target="_blank" rel="noopener noreferrer" href={entry.url}>
      <Icon name="external" size={15} /><bdi>{entry.title}</bdi></a>)}
  </section>;
}

export function TrackPicker({ movie, value, change, disabled }: {
  movie: LibraryMovie; value: Preselection; change(selection: Preselection): void; disabled: boolean;
}) {
  const edition = editionFor(movie), t = useMessages();
  const groups = mediaTrackGroups(edition?.tracks, deviceTrackPreferences());
  if (!groups.length) return null;
  return <div className="detail-tracks">
    {groups.map(({ kind, rows, choices }) => {
      const audio = kind === 'audio';
      const label = t(audio ? 'player:audioTrack' : 'player:subtitles');
      if (audio && rows.length === 1) {
        const single = rows[0]!;
        return <span key={kind} className="choice-static" title={displayTrack(single)}>
          <Icon name="volume" size={16} /><span><span className="sr-only">{label} </span>{single.label}</span>
        </span>;
      }
      return <ChoiceMenu<number> key={kind} className="track-menu" label={label} hideLabel triggerIcon={audio ? 'volume' : 'subtitles'}
        {...trackMenuOptions(choices, rows)} value={value[kind] ?? -2} disabled={disabled}
        onChange={next => change({ [kind]: next === -2 ? undefined : next })} />;
    })}
  </div>;
}

const compactEpisodeQuery = '(max-width: 519px)';

export function useCompactEpisodeNav() {
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia(compactEpisodeQuery).matches);
  const restore = useRef<{ bar: HTMLElement; next: boolean }>(undefined);
  useEffect(() => {
    const media = window.matchMedia(compactEpisodeQuery);
    const onChange = () => {
      // Capture the active half before the split buttons and their dialogs unmount.
      const active = document.activeElement;
      const bar = active?.closest<HTMLElement>('.library-detail-actions[data-episode]');
      if (bar && active) restore.current = { bar, next: !!active.closest('.detail-episode-split, .detail-next') };
      setCompact(media.matches);
    };
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  useLayoutEffect(() => {
    const saved = restore.current;
    restore.current = undefined;
    if (!saved?.bar.isConnected) return;
    if (document.activeElement !== document.body && document.activeElement !== saved.bar.closest('dialog')) return;
    const candidates = saved.next ? ['.detail-next', '.detail-series', '.detail-back'] : ['.detail-back'];
    for (const selector of candidates) {
      const target = saved.bar.querySelector<HTMLButtonElement>(selector + ':enabled');
      if (target?.getClientRects().length) { target.focus({ preventScroll: true }); break; }
    }
  }, [compact]);
  return compact;
}

type PickerOption = {
  id: string; code?: string; title: string; current: boolean; played?: boolean; missing?: boolean; choose(): void;
};

function seasonOptions<T extends SourceSeasonEntry>(title: string,
  seasons: readonly T[], currentId: string | undefined, select: (season: T) => void): PickerOption[] {
  return seasons.map(entry => {
    const { label, caption } = seasonHeading(entry, title);
    return { id: entry.id, code: caption ? label : undefined, title: caption || label, current: entry.id === currentId,
      played: entry.played, choose: () => select(entry) };
  });
}

/** The season and episode halves share one menu, including focus, retry and keyboard navigation. */
function DetailPicker({ kind, label, busy, disabled, page, options }: {
  kind: 'season' | 'episode'; label: string; busy: boolean; disabled?: boolean;
  page?: EpisodePage; options(): PickerOption[];
}) {
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const episodes = kind === 'episode';
  const name = t(episodes ? 'player:selectEpisode' : 'catalog:seasons');
  const title = name === label ? name : name + ' · ' + label;
  const items = open ? options() : [];
  const selected = items.find(row => row.current)?.id;
  useCenteredCurrentFocus(open && !!items.length, list, `${selected}:${items.length}`);
  useLayoutEffect(() => {
    if (open && page?.failed) retry.current?.focus({ preventScroll: true });
  }, [open, page?.failed]);

  return <>
    <button ref={trigger} type="button" className={`secondary detail-${kind}-picker`}
      disabled={busy || disabled || page && !page.enabled} aria-label={title} aria-haspopup="dialog" aria-expanded={open} title={title}
      onClick={() => setOpen(true)} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span>{label}</span>
    </button>
    {open && <AnchoredPopover trigger={trigger} width={episodes ? 352 : 268} maxHeight={episodes ? 400 : 340}
      sheetOnCompact={false} centerCompact="short" title={title} hideHeader className="season-episode-popover" onClose={() => setOpen(false)}>
      {page?.failed ? <RetryNotice ref={retry} message={t('library:requestError')} retry={page.retry} pending={page.pending} />
        : items.length ? <div ref={list} className="season-episode-list">
          {items.map(row => <button key={row.id} type="button" className="anchored-popover-item season-episode-item"
            data-played={!row.current && row.played || undefined} aria-current={row.current || undefined}
            disabled={busy || row.missing} onClick={() => { setOpen(false); row.choose(); }}>
            {row.code && <span className="season-ep-code">{row.code}</span>}
            <span className="season-ep-title" dir="auto">{row.title}</span>
            {row.current && <Icon name="check" size={16} />}
          </button>)}
        </div> : <p role="status" className="season-episode-status">{t(page?.pending ? 'library:loading' : 'library:noEpisodes')}</p>}
    </AnchoredPopover>}
  </>;
}

export function SeriesSeasonSplitNav<T extends SourceSeasonEntry>({ seriesTitle, seasons, currentSeasonId, busy, onBack, selectSeason }: {
  seriesTitle: string; seasons: readonly T[]; currentSeasonId: string; busy: boolean;
  onBack(): void; selectSeason(season: T): void;
}) {
  const t = useMessages();
  const backLabel = t('library:musicBack') + ' · ' + seriesTitle;
  return <div className="detail-split-pill detail-parent-split">
    <button type="button" className="secondary detail-back" data-parent disabled={busy}
      aria-label={backLabel} title={backLabel} onClick={onBack}>
      <Icon name="back" /><span className="sr-only">{seriesTitle}</span>
    </button>
    <DetailPicker kind="season" label={seriesTitle} busy={busy} disabled={!seasons.length}
      options={() => seasonOptions(seriesTitle, seasons, currentSeasonId, season => {
        if (season.id !== currentSeasonId) selectSeason(season);
      })} />
  </div>;
}

export function MovieBackNav({ label, hasParent, playing, backToWork, current, compact, page, busy, onBack, selectSeason }: {
  label: string; hasParent: boolean; playing: boolean; backToWork?: boolean; current: LibraryMovie;
  compact: boolean; page: EpisodePage; busy: boolean; onBack(): void;
  selectSeason(season: SourceSeasonEntry): void;
}) {
  const t = useMessages();
  const screen = useContext(EpisodeScreen);
  const backLabel = playing ? t('library:backToDetails') : backToWork ? t('library:musicBack')
    : hasParent ? t('library:musicBack') + ' · ' + label : label;
  const back = <button type="button" className="secondary detail-back" data-parent={hasParent || undefined}
    data-compact-back={compact && hasParent || undefined} disabled={busy || screen?.stopping}
    aria-label={backLabel} title={backLabel}
    onClick={() => {
      if (screen?.stop.current) screen.stop.current();
      else onBack();
    }}>
    <Icon name="back" /><span className="sr-only">{label}</span>
  </button>;
  if (!hasParent || compact) return back;
  return <div className="detail-split-pill detail-parent-split">
    {back}
    <DetailPicker kind="season" label={label} busy={busy} page={page} options={() => {
      const context = page.value;
      if (!context) return [];
      const { seasons, current: selected } = episodeSeasons(context, current);
      return seasonOptions(context.detail.title, seasons, selected?.id, selectSeason);
    }} />
  </div>;
}

export function NextEpisodeButton({ compact, title, busy, onNext }: {
  compact: boolean; title: string; busy: boolean; onNext(): void;
}) {
  const t = useMessages();
  return <button type="button" className="secondary detail-next" data-compact-next={compact || undefined}
    aria-label={t('library:nextEpisode')} title={title} disabled={busy} onClick={onNext}>
    <Icon name={compact ? 'next' : 'forward'} size={compact ? 18 : 20} />
  </button>;
}

export function EpisodeSplitNextNav({ label, current, page, busy, selectEpisode, children }: {
  label: string; current: LibraryMovie; children: ReactNode; page: EpisodePage; busy: boolean;
  selectEpisode(choice: EpisodeContext & { next: LibraryEpisode }): void;
}) {
  return <div className="detail-split-pill detail-episode-split">
    <DetailPicker kind="episode" label={label} busy={busy} page={page} options={() => {
      const context = page.value;
      if (!context) return [];
      const rows = episodeSeasons(context, current).current?.rows ?? context.episodes;
      return rows.map(entry => {
        const { number: code, title } = episodeLabels(entry);
        const selected = entry.id === current.id;
        return { id: entry.id, code, title: title || (!code && !entry.spoilerHidden ? entry.title : ''),
          current: selected, played: entry.played, missing: entry.missing,
          choose: () => { if (!selected) selectEpisode({ ...context, next: entry }); } };
      });
    }} />
    {children}
  </div>;
}

function PersonProfile({ person, biography }: {
  person: NonNullable<ReturnType<typeof useExtra>['person']>; biography: ReturnType<typeof useCredits>['biography'];
}) {
  const { formatLocale } = useDeviceFormats(), t = useMessages();
  const time = Date.parse(person.birthDate?.slice(0, 10) ?? '');
  const born = Number.isFinite(time) && time > Date.UTC(1500, 0) ? t('library:born', {
    date: new Intl.DateTimeFormat(formatLocale, { dateStyle: 'medium', timeZone: 'UTC' }).format(time),
  }) : undefined;
  const facts = [born, person.birthplace].filter(Boolean).join(' · ');
  return <>
    {facts && <p className="person-facts" dir="auto">{facts}</p>}
    {person.overview && <Synopsis text={person.overview} expansion={biography} />}
  </>;
}

type CreditPage = ReturnType<typeof useExtra>;

function CreditMore({ page, preview }: { page: CreditPage; preview?: boolean }) {
  const t = useMessages(), next = useRef<number | undefined>(undefined);
  const footer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (next.current === undefined || page.busy) return;
    const row = footer.current;
    const target = row?.previousElementSibling?.querySelectorAll<HTMLButtonElement>('.card-link, .episode-link')[next.current]
      ?? row?.querySelector('button') ?? row?.closest('dialog')?.querySelector<HTMLButtonElement>('.library-page-head .navigate');
    if (target && target.getClientRects().length && (document.activeElement === document.body || row?.contains(document.activeElement))) {
      focusAndReveal(target);
    }
    next.current = undefined;
  }, [page.entries.length, page.busy]);
  return <div ref={footer} className="credits-footer" hidden={preview && !!page.entries.length}>
    {page.failed && <p role="alert">{t('library:requestError')}</p>}
    {page.busy ? <p role="status">{t('library:loading')}</p> : page.more &&
      <button type="button" className="secondary credits-more" onClick={() => {
        next.current = page.entries.length;
        page.load();
      }}>{t(page.failed ? 'common:retry' : 'home:more')}<Icon name={page.failed ? 'reload' : 'down'} size={16} /></button>}
  </div>;
}

type CreditKind = 'movie' | 'series';

function CreditGroup({ page, kind, choose, viewAll }: {
  page: CreditPage; kind: CreditKind; choose: Open; viewAll?(kind: CreditKind, trigger: HTMLButtonElement): void;
}) {
  const t = useMessages(), { formatLocale } = useDeviceFormats();
  const series = kind === 'series';
  const works = page.entries.filter(entry => entry.kind === kind);
  const grid = useRef<HTMLUListElement>(null);
  const [columns, setColumns] = useState<number>();
  const preview = !!viewAll;
  const total = works.length;
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node || !preview || !total) return;
    const measure = () => {
      if (!node.clientWidth) return;
      // The resolved auto-fill tracks include empty columns. Show exactly one row.
      const size = getComputedStyle(node).gridTemplateColumns.split(' ').length;
      const active = document.activeElement;
      if (active instanceof HTMLButtonElement && node.parentElement?.contains(active)) {
        const cards = [...node.querySelectorAll<HTMLButtonElement>('.card-link')];
        if (node.previousElementSibling?.contains(active) && size >= total && !page.more && cards[0]) {
          focusAndReveal(cards[0]);
        } else if (cards.indexOf(active) >= size) {
          focusAndReveal(cards[size - 1]!);
        }
      }
      setColumns(size);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [preview, total, page.more]);
  if (!total && !page.failed && !page.more && !page.busy) return null;
  const expandable = total > 0 && (page.more || (columns !== undefined && total > columns));
  const count = page.more || page.busy ? page.total : total;
  const label = <>{t(series ? 'library:shows' : 'library:movies')}
    {count != null && count > 0 && !page.failed && <small>{formatNumber(count, formatLocale)}</small>}</>;
  return <section className="credit-group">
    <h3>{viewAll && expandable ? <button className="credit-all" type="button" data-detail-entry={kind} onClick={event => viewAll(kind, event.currentTarget)}>
      {label}<span>{t('library:viewAllCredits')}<Icon name="chevron-right" size={16} /></span>
    </button> : label}</h3>
    <ul className="credit-grid" onKeyDown={moveInGrid} data-preview={preview || undefined} ref={grid}>
      {(preview ? works.slice(0, columns) : works).map(entry => {
        const years = entry.year && entry.endYear && entry.endYear > entry.year ? entry.year + '–' + entry.endYear : entry.year;
        return <li key={entry.id} data-detail-entry={kind + ':' + entry.id}>
          <BrowseCard title={entry.title} lang={entry.titleLanguage} subtitle={years} poster={entry.posterUrl ?? entry.thumbUrl}
            fallback={series ? 'tv' : 'film'} played={entry.played} busy={!!entry.missing} open={button => choose(entry, button)} />
        </li>;
      })}
    </ul>
    <CreditMore page={page} preview={preview} />
  </section>;
}

export function WorksDialog({ source, slotId, itemId, visit, open, discovery, navigation }: {
  discovery?: CreditKind; visit: WorkVisit; navigation: WorkActions;
  source: Source; slotId: string; itemId: string; open: Open;
}) {
  const { person } = visit;
  const catalog = useCatalogPending(navigation.busy);
  const attempt = useRef<{ controller: AbortController; trigger: HTMLButtonElement }>(undefined);
  useLayoutEffect(() => () => attempt.current?.controller.abort(), []);
  function reset() {
    attempt.current?.controller.abort();
    attempt.current = undefined;
    if (navigation.error) navigation.clearError();
  }
  function close() { reset(); navigation.select(); }
  const t = useMessages(), [show, setShow] = useState(visit.show);
  const { id, name, movies, series, loading, empty, profileOnly, biography, snapshot } = useCredits(source.video, slotId, itemId, visit);
  const selectedSeries = useMemo(() => show && { seriesId: show.id }, [show]);
  const episodes = useExtra(source.video, slotId, id, 'filmography', !!show, selectedSeries, visit.episodes);
  const [category, setCategory] = useState(visit.category);
  const header = useRef<HTMLElement>(null);
  const positions = useRef(new Map(visit.positions));
  const depth = Number(!!category) + Number(!!show);
  const blur = useContext(VideoPreferences)!.spoilerBlur.value === 'true';
  const rows = episodes.entries.filter(entry => entry.kind === 'episode');
  const count = episodes.more || episodes.busy ? episodes.total : rows.length;
  useLayoutEffect(() => {
    const dialog = header.current?.closest('dialog');
    if (!dialog) return;
    const saved = positions.current.get(depth);
    positions.current.delete(depth);
    restorePosition(dialog, saved, header.current?.querySelector('button'), header.current);
  }, [depth]);
  function remember(button: HTMLButtonElement) {
    const entry = button.closest<HTMLElement>('[data-detail-entry]')?.dataset.detailEntry;
    if (entry) positions.current.set(depth, { top: button.closest('dialog')!.scrollTop, entry });
  }
  function viewAll(kind: CreditKind, trigger: HTMLButtonElement) {
    if (navigation.busy) return;
    reset();
    remember(trigger);
    setCategory(kind);
  }
  function choose(entry: SourceMediaCard, trigger: HTMLButtonElement) {
    if (navigation.busy) return;
    if (person && !discovery && entry.kind === 'series') {
      reset();
      remember(trigger);
      setShow(entry);
    } else openWork(entry, trigger);
  }
  function openWork(entry: SourceMediaCard, trigger: HTMLButtonElement) {
    if (navigation.busy) return;
    if (entry.id === itemId && (!discovery || entry.kind === discovery)) { close(); return; }
    trigger.focus({ preventScroll: true });
    remember(trigger);
    navigation.remember({ ...snapshot, category, show, positions: positions.current, episodes: episodes.snapshot });
    const controller = new AbortController();
    attempt.current = { controller, trigger };
    catalog.opening(trigger);
    open(entry, trigger, controller.signal);
  }
  function back() {
    reset();
    if (navigation.busy) return;
    if (show) setShow(undefined);
    else if (category) setCategory(undefined);
    else navigation.select();
  }
  return <Modal title={name} className={person ? 'person-modal' : 'person-modal term-modal'} dismissOnBackdrop={close} onCancel={back}
    navigation={{ icon: 'back', ref: header, subtitle: show ? t('library:episodeCredits') : person?.role && creditRole(t, person.role),
      cover: person && <span className="person-art"><Artwork variant="avatar" url={person.imageUrl} fallback={<Icon name="user" size={32} />} /></span> }}>
    <div hidden={!!show || !!category}>
      {movies.person && <PersonProfile person={movies.person} biography={biography} />}
      {!profileOnly && <div className="filmography">
        {loading ? <p role="status">{t('library:loading')}</p> : empty ? <p>{t('home:noResults')}</p> : <>
          <CreditGroup kind="movie" page={movies} choose={choose} viewAll={viewAll} />
          <CreditGroup kind="series" page={series} choose={choose} viewAll={viewAll} />
        </>}
      </div>}
    </div>
    {category && <div className="filmography" hidden={!!show}>
      <CreditGroup kind={category} page={category === 'movie' ? movies : series} choose={choose} />
    </div>}
    {show && <section className="filmography">
      <h3 className="credits-heading">
        <button className="credit-all" type="button" data-detail-entry="series-link" onClick={event => openWork(show, event.currentTarget)}>
          <bdi>{show.title}</bdi>
          {count != null && !episodes.failed && <small>{t('library:episodeCount', { count })}</small>}
          <span>{t('library:fullSeries')}<Icon name="chevron-right" size={16} /></span>
        </button>
      </h3>
      <ul className="episode-list">
        {rows.map((entry, index) => {
          const number = entry.seasonNumber;
          return <Fragment key={entry.id}>
            {number !== undefined && number !== rows[index - 1]?.seasonNumber &&
              <li className="credit-season"><h4>{number === 0 ? t('library:special') : t('library:seasonNumber', { number })}</h4></li>}
            <Episode entry={{ ...entry, seriesName: show.title }} season={number} busy={false}
              spoilerBlur={blur} open={button => openWork(entry, button)} />
          </Fragment>;
        })}
      </ul>
      <CreditMore page={episodes} />
      {count === 0 && !episodes.failed && <p>{t('library:noEpisodeCredits')}</p>}
    </section>}
    {catalog.pending}
    {navigation.error && <RetryNotice message={navigation.error} retry={() => attempt.current?.trigger.click()} />}
  </Modal>;
}

function MoreVideos({ source, slotId, id, kind, open, title, optional, empty }: {
  source: Source; slotId: string; id: string; kind: SourceVideoExtra; open: Open; title: string; optional?: boolean; empty?: ReactNode;
}) {
  const t = useMessages(), rows = useContext(WorkNavigation)?.rows;
  const page = useExtra(source.video, slotId, id, kind, true, undefined, rows?.get(kind));
  // Restore loaded rows with the detail so the scroll range exists before focus is restored.
  useLayoutEffect(() => {
    if (page.snapshot) rows?.set(kind, page.snapshot);
  }, [rows, kind, page.snapshot]);
  if (!page.entries.length && !page.failed && !page.busy) return empty ?? null;
  if (!page.entries.length && optional) return null;
  return <section className="extra-row" data-detail-row={kind}>
      <div className="extra-heading">
        <h2>{title}</h2>
        {page.busy && <span role="status">{t('library:loading')}</span>}
        {page.more && <button className="secondary" onClick={page.load}>{t(page.failed ? 'common:retry' : 'home:more')}</button>}
      </div>
      {page.failed && <p role="alert">{t('library:requestError')}</p>}
      {!!page.entries.length && <CatalogRail count={page.entries.length}>
        {page.entries.map((entry, i) => {
          const info = entry.kind === 'episode' ? [entry.seriesName, formatEpisodeTag(entry)].filter(Boolean).join(' · ') : entry.year;
          return <button key={entry.id + i} data-detail-entry={kind + ':' + entry.id} disabled={entry.missing} onClick={event => open(entry, event.currentTarget)}>
            <span className="extra-thumb">
              <Artwork lazy variant="card" url={entry.thumbUrl ?? entry.posterUrl} fallback={<Icon name={cardIcon[entry.kind]} />} />
            </span>
            <HoverTitle>{entry.title}</HoverTitle>
            {info && <HoverTitle as="small">{String(info)}</HoverTitle>}
          </button>;
        })}
      </CatalogRail>}
  </section>;
}

export function Related({ source, item, open, enabled }: {
  source: Source; item: VideoItem; open: Open; enabled: boolean;
}) {
  const works = useContext(WorkNavigation);
  const discovery = 'discovery' in item ? item.discovery : undefined;
  const slotId = item.slotId, t = useMessages();
  if (item.spoilerHidden || !slotId && !discovery) return null;
  const props = slotId && !discovery ? { source, slotId, id: item.id, open } : undefined;
  const parts = videoParts(item);
  return <>
    {props && parts && <MoreVideos {...props} id={parts.id} kind="parts" title={t('library:parts')} />}
    {props && item.trailerCount ? <MoreVideos {...props} kind="trailers" title={t('library:trailers')}
      empty={<TrailerLinks trailers={item.remoteTrailers} />} />
      : <TrailerLinks trailers={item.remoteTrailers} />}
    {props && !!item.featureCount && <MoreVideos {...props} kind="features" title={t('library:extras')} />}
    {props && enabled && <MoreVideos {...props} kind="themes" optional title={t('library:themes')} />}
    <CastList people={item.people} select={works && slotId ? person => works.select({ person }) : undefined} />
    {slotId && works?.visit && <WorksDialog source={source} slotId={slotId} itemId={item.id} discovery={discovery} visit={works.visit} navigation={works} open={open} />}
    {props && enabled && <MoreVideos {...props} kind="similar" optional title={t('library:similar')} />}
  </>;
}

export function TechnicalInfo({ movie }: { movie: LibraryMovie }) {
  const t = useMessages(), [dialog, show] = useState(false);
  const { formatLocale } = useDeviceFormats();
  const preference = useContext(VideoPreferences)!.showMedia;
  const edition = editionFor(movie);
  if (!edition) return null;
  const info = mediaFacts(edition, formatLocale);
  const groups = mediaTrackGroups(edition.tracks);
  if (!info.length && !groups.length) return null;
  const content = <div className="media-info">
    {!!info.length && <p>{info.map((value, index) => <bdi key={index}>{value}</bdi>)}</p>}
    {groups.map(({ kind, title, rows, shared }) => <section key={kind}>
      <h3><Icon name={kind === 'audio' ? 'volume' : 'subtitles'} size={16} />
        {title}<span>{formatNumber(rows.length, formatLocale)}</span>
        {shared && <bdi>{shared}</bdi>}
      </h3>
      <ul data-formats={(!shared && rows.some(row => row.note)) || undefined}>
        {rows.map(({ value, label, note }) => <li key={value}>
          <bdi>{label}</bdi>{note && <small dir="auto">{note}</small>}
        </li>)}
      </ul>
    </section>)}
  </div>;
  return preference.value === 'true' ? <section className="extra-row"><h2>{t('library:mediaInfo')}</h2>{content}</section>
    : <><button className="secondary" onClick={() => show(true)}>{t('library:mediaInfo')}</button>
      {dialog && <Modal navigation={{ icon: 'close' }} dismissOnBackdrop title={t('library:mediaInfo')} onCancel={() => show(false)}>{content}</Modal>}</>;
}

function ChapterRail({ movie, disabled, jump }: { movie: LibraryMovie; disabled: boolean; jump(time: number): void }) {
  const t = useMessages(), label = t('library:showChapters');
  const current = resumeChapterIndex(movie);
  const [focused, focus] = useState<number>();
  return <section className="extra-row chapter-row">
    <CatalogRail count={movie.chapters.length} toolbar={{ label, current }}>
      {movie.chapters.map((chapter, i) => {
        const title = chapterName(chapter, i, t), time = formatPlaybackTime(chapter.start);
        return <button key={i} disabled={disabled} aria-current={current === i || undefined}
          tabIndex={i === (focused ?? Math.max(0, current)) ? 0 : -1} onFocus={() => focus(i)} onBlur={() => focus(undefined)}
          aria-label={title + ' · ' + t('library:jumpTo', { time })} onClick={() => jump(chapter.start)}>
          <HoverTitle>{title}</HoverTitle>
          <time>{current === i && <Icon name="play" size={14} />}<bdi dir="ltr">{time}</bdi></time>
        </button>;
      })}
    </CatalogRail>
  </section>;
}

type Sequence = { playing: LibraryMovie; steps: VideoStep[]; index: number; serial: number };
export function EditionPlayer({ movie, settings, source, release, disabled, playback, playbackAllowed = true, autoplay, selection, stopped, active,
  versionRecovery, children, onNext, nextLabel, renderEpisodes, receiverServer, seriesLogo, onSyncPlay }: {
  children(action: ReactNode, source: Source): ReactNode;
  movie: LibraryMovie; source: Source; settings?: SourceDisplaySettings; selection: Preselection;
  playbackAllowed?: boolean;
  versionRecovery?: ReactNode;
  release: RefObject<((continueEpisode?: boolean) => Promise<boolean>) | null>; disabled: boolean; playback?: LibraryPlaybackBackend;
  autoplay: boolean; stopped(completed: boolean): void; active(playing: boolean): void;
  onNext?(): void; nextLabel?: string; onSyncPlay?(): void; receiverServer?: string; seriesLogo?: string;
  renderEpisodes?(close: (resumeCurrent: boolean) => void): ReactNode;
}) {
  const cinema = useContext(VideoPreferences)!.cinema;
  const { automatic } = useDevicePreferences();
  const [sequence, play] = useState<Sequence>(), [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof videoStartFailure> & { retry(): void; position: number }>();
  const t = useMessages(), request = useRef(0), once = useRef(false);
  const position = resumeAt(movie, settings);
  const pending = useRef<((continueEpisode?: boolean) => Promise<boolean>) | null>(null);
  const screen = useContext(EpisodeScreen);
  const setScreenActive = screen?.setActive;
  const generation = useRef(0);
  const start = useRef<HTMLButtonElement>(null), restoreStart = useRef(false);
  useLayoutEffect(() => {
    // Refreshing playback progress can keep Resume disabled after the player unmounts.
    if (!restoreStart.current || sequence || busy || disabled || !cinema.loaded) return;
    restoreStart.current = false;
    const button = start.current;
    const dialog = button?.closest('dialog');
    if (button && (document.activeElement === document.body || document.activeElement === dialog || document.activeElement === dialog?.querySelector('.detail-back'))) {
      button.focus({ preventScroll: true });
    }
  }, [sequence, busy, disabled, cinema.loaded]);
  useEffect(() => {
    const stop = async (continueEpisode = false) => {
      ++request.current;
      if (!continueEpisode) setScreenActive?.(false);
      const result = pending.current ? await pending.current(continueEpisode) : false;
      setBusy(false); play(undefined); setProblem(undefined); active(false);
      return result;
    };
    release.current = stop;
    return () => { ++request.current; if (release.current === stop) release.current = null; active(false); };
  }, [release, active, setScreenActive]);

  useLayoutEffect(() => {
    if (playbackAllowed) return;
    ++request.current;
    once.current = true;
    setBusy(false); play(undefined); setProblem(undefined); active(false); setScreenActive?.(false);
  }, [playbackAllowed, active, setScreenActive]);

  async function begin(at: number, mode: 'all' | 'main' | 'skip' = 'all', next?: { steps: VideoStep[]; index: number }) {
    if (!playbackAllowed) return;
    preparePlaybackAudio();
    // Overlap engine startup with playback negotiation only once playback is requested.
    if (!playback && !movie.protectedContent && browserDecoderAvailable() && editionFor(movie)?.container?.toLowerCase() === 'mkv')
      void loadPlaybackDecoder().catch(() => {});
    const serial = ++request.current;
    setBusy(true); setProblem(undefined);
    let step: VideoStep | undefined;
    try {
      const steps = next?.steps ?? await videoPlan(source.video, movie, at, cinema.value === 'true' && mode === 'all', mode === 'main',
        () => serial === request.current);
      if (serial !== request.current) return;
      const index = next?.index ?? 0;
      step = steps[index]!;
      const playing = await resolveVideoStep(source.video, movie, step);
      if (serial !== request.current) return;
      if (!next && automatic.value === 'true' && screen && !screen.active) {
        screen.setActive(true);
        screen.system.enter(true);
      }
      active(true);
      play({ playing, steps, index, serial: ++generation.current });
    } catch (reason) {
      if (serial === request.current) {
        screen?.setActive(false);
        setProblem({ ...videoStartFailure(reason, step), retry: () => void begin(at, mode, next), position: at });
      }
    } finally { if (serial === request.current) setBusy(false); }
  }
  useEffect(() => {
    if (!playbackAllowed || !autoplay || once.current || !cinema.loaded || movie.missing) return;
    let live = true;
    queueMicrotask(() => { if (live) { once.current = true; void begin(position); } });
    return () => { live = false; };
  }, [playbackAllowed, autoplay, cinema.loaded, position, movie.missing]);

  if (movie.missing) return children(<p>{t('library:missing')}</p>, source);
  if (!playbackAllowed) return children(<p role="status">{t('library:forbidden')}</p>, source);
  if (sequence) {
    const { playing, steps, index, serial } = sequence;
    const main = steps[index]?.role === 'main';
    return children(<div className="detail-playing">
      {!main && <h2 dir="auto">{playing.title}</h2>}
      <LibraryMoviePlayer key={serial} movie={playing} autoplay source={source} release={pending} disabled={disabled}
        receiverServer={main ? receiverServer : undefined} onNext={main ? onNext : undefined} nextLabel={nextLabel} seriesLogo={main ? seriesLogo : undefined}
        onSyncPlay={main ? onSyncPlay : undefined} renderEpisodes={main ? renderEpisodes : undefined}
        playback={playback} selection={main ? selection : undefined} versionRecovery={main ? versionRecovery : undefined} onStopped={complete => {
          restoreStart.current = !complete;
          play(undefined); active(false);
          if (screen?.host.current && !complete) screen.host.current.scrollTop = 0;
          if (complete && index < steps.length - 1) void begin(position, 'all', { steps, index: index + 1 });
          else stopped(complete);
        }} />
    </div>, source);
  }
  return <>
    {children(<PlaybackStart ref={start} resume={movie.position} disabled={busy || disabled || !cinema.loaded}
      label={t(movie.position > 0 ? 'library:resume' : 'player:start')} start={restart => void begin(restart ? 0 : position)}>
      {busy && <p role="status">{t('library:loading')}</p>}
    </PlaybackStart>, source)}
    {problem && <Confirmation title={problem.problem ? typeof problem.problem === 'string' ? t(problem.problem) : t('diagnostics:mediaHttp', problem.problem)
      : t(problem.stage === 'parts' ? 'library:partsUnavailable' : 'library:introsUnavailable')} onCancel={() => setProblem(undefined)}
      action={{ label: t('common:retry'), run: problem.retry }}
      alternative={problem.fallback ? { label: t(problem.fallback === 'main' ? 'library:playHere' : 'library:noIntro'),
        run: () => void begin(problem.position, problem.fallback) } : undefined} />}
    {!movie.spoilerHidden && movie.chapters.length > 0 && <ChapterRail movie={movie} disabled={busy || disabled}
      jump={time => void begin(time, 'skip')} />}
  </>;
}
