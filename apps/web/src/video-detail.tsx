import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { EpisodeScreen, useEpisodeScreen } from './video-fullscreen';
import { preparePlaybackAudio } from './browser-levels';
import { loadPlaybackDecoder } from './file-player';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { diagnosticValue, formatMeasurement, formatNumber, formatPlaybackTime } from '@mediamanager/i18n';
import { describeTrack, detailSeasons, displayTrack, editionFor, episodeTitle, finishTime, mediaBadges, remainingTime, resolveVideoStep, resumeAt, useExtra,
  useCredits, useVideoPreferences, videoPlan, workTerms, type VideoItem, type EpisodeContext, type Preselection, type VideoStep, type WorkSelection } from '@mediamanager/app-state/video';
import type { SourceCatalogDetail, SourceDisplaySettings, SourceMediaCard, SourceSeasonEntry, SourceTrackSummary, SourceVideoArtwork, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, openLibrarySource } from './library-source';
import { CatalogRail, revealRailItem } from './catalog-rail';
import { BrowseCard } from './catalog-card';
import { moveInGrid } from './gamepad-navigation';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { AnchoredPopover, ChoiceMenu, observeScrollEdges } from './selection-controls';
import { CardFlag } from './card-flag';
import { HoverTitle } from './hover-title';
import { MediaImage, type MediaImageVariant } from './media-image';
import { Modal, useModal } from './modal';
import { useDevicePreferences } from './device-preferences';
import { Icon } from './icon';
import './video-detail.css';

type Source = ReturnType<typeof openLibrarySource>;
type Open = (card: SourceMediaCard, button: HTMLButtonElement, signal?: AbortSignal) => void;
type DetailPosition = { top: number; entry: string; offsets?: Map<string, number> };
type DetailRows = Map<SourceVideoExtra, NonNullable<CreditPage['snapshot']>>;
type WorkVisit = WorkSelection & {
  category?: CreditKind; show?: SourceMediaCard; positions?: Map<number, DetailPosition>;
  episodes?: CreditPage['snapshot'];
};
const WorkNavigation = createContext<{
  busy: boolean; error?: string; clearError(): void;
  rows: DetailRows; visit?: WorkVisit; select(visit?: WorkVisit): void; remember(visit: WorkVisit): void;
} | null>(null);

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

export function DetailSheet({ children, name, tools, busy, error, clearError, depth, dismiss, item, series, season }: {
  error?: string; clearError(): void;
  item?: LibraryMovie | SourceCatalogDetail; series?: LibrarySeries | SourceCatalogDetail; season?: SourceSeasonEntry;
  depth: number; children: ReactNode; name: string; tools: ReactNode; busy: boolean; dismiss(): void | Promise<void>;
}) {
  const t = useMessages(), panel = useRef<HTMLDialogElement>(null);
  const outside = useRef(false);
  // The season button navigates within this sheet. Native Back dismisses it
  // just like tapping the backdrop, even when the episode fills the screen.
  const screen = useEpisodeScreen(() => { if (!busy) return dismiss(); });
  useModal(panel, undefined, true, 'detail', depth, screen.dismiss);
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
  useLayoutEffect(() => {
    const scroll = screen.host.current;
    if (!scroll) return;
    const saved = positions.get(depth);
    for (const key of positions.keys()) if (key >= depth) positions.delete(key);
    const target = restorePosition(scroll, saved, scroll.querySelector('h1'), scroll.querySelector<HTMLElement>('.library-detail-actions'));
    // Reopening a works dialog skips the original click. Keep its anchor for the next selection.
    if (target && saved?.work) positions.set(depth, { ...saved, work: undefined });
    setSelection(target && saved?.work ? { depth, work: saved.work } : undefined);
    scroll.toggleAttribute('data-scrolled', scroll.scrollTop > 8);
  }, [depth, seasonPage, screen.host, positions]);
  // The next button and the episode picker replace the current detail in place.
  useLayoutEffect(() => {
    if (episode) positions.set(depth - 1, { entry: episode, top: positions.get(depth - 1)?.top ?? 0 });
  }, [depth, episode, positions]);
  function back() {
    const node = panel.current;
    if (!node || busy) return;
    if (screen.stop.current) { screen.stop.current(); return; }
    node.querySelector<HTMLButtonElement>('.detail-back')?.click();
  }
  return <dialog ref={panel} className="detail-sheet media-sheet" data-series={!!series || (item && 'type' in item && item.type === 'episode') || undefined}
    aria-label={name} aria-busy={busy} onCancel={event => {
    event.preventDefault();
    if (!document.fullscreenElement) back();
  }} onPointerDown={event => {
    outside.current = event.button === 0 && event.target === event.currentTarget;
  }} onClick={event => {
    if (outside.current && event.target === event.currentTarget && !busy) dismiss();
    outside.current = false;
  }}>
    {!screen.active && <div className="sheet-handle" data-handle="" aria-hidden="true" />}
    <div ref={screen.host} className="detail-scroll" data-episode-full={screen.active || undefined} onClickCapture={event => {
      if ((event.target as Element).closest('dialog') !== panel.current) return;
      const node = (event.target as Element).closest<HTMLElement>('[data-detail-entry]');
      if (node?.dataset.detailEntry) positions.set(depth, { entry: node.dataset.detailEntry, top: event.currentTarget.scrollTop,
        offsets: new Map(detailRails(event.currentTarget).map(([name, rail]) => [name, rail.scrollLeft])), rows });
    }} onScroll={({ currentTarget }) => {
      currentTarget.toggleAttribute('data-scrolled', currentTarget.scrollTop > 8);
    }}>
      <DetailBackdrop item={item ?? season ?? series} series={series} season={season} />
      <div className="detail-tools">{tools}</div>
      <EpisodeScreen.Provider value={screen}>
        <WorkNavigation.Provider value={{ rows, visit, select, remember, busy, error, clearError }}>{children}</WorkNavigation.Provider>
      </EpisodeScreen.Provider>
      {!visit && busy && <p role="status">{t('library:loading')}</p>}
      {!visit && error && <p role="alert" className="error">{error}</p>}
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

export function Summary({ item, locale, hourCycle = 'auto', heading, settings, source, context, children, playing }: {
  playing?: boolean;
  item: VideoItem; locale: string; hourCycle?: 'auto' | 'h23' | 'h12';
  heading: RefObject<HTMLHeadingElement | null>; source: Source; settings?: SourceDisplaySettings; context?: ReactNode; children?: ReactNode;
}) {
  const prefs = useVideoPreferences(source, false), t = useMessages();
  const [now, refresh] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => refresh(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const movie = 'versions' in item ? item : undefined;
  const works = useContext(WorkNavigation);
  const duration = 'duration' in item && item.duration > 0 ? formatPlaybackTime(item.duration) : undefined;
  const remaining = movie && remainingTime(movie);
  const ends = movie && prefs.showFinish.value === 'true' ? finishTime(movie.duration, movie.position, locale, now, hourCycle) : undefined;
  const seasons = 'seasons' in item ? item.seasons : undefined;
  const seasonCount = seasons?.filter(row => row.number !== 0).length;
  const info = [item.year, seasonCount ? t('library:seasonCount', { count: seasonCount }) : undefined,
    'episodeCount' in item && item.episodeCount ? t('library:episodeCount', { count: item.episodeCount }) : undefined,
    duration, item.contentRating].filter(Boolean);
  const rating = item.communityRating ? formatMeasurement(item.communityRating, locale, 1) : undefined;
  const badges = movie ? mediaBadges(editionFor(movie)) : [];
  const poster = prefs.poster.value === 'true' ? item.posterUrl : undefined;
  const screen = useContext(EpisodeScreen);
  const returnLink = (label: ReactNode) => playing && screen
    ? <button className="detail-return" type="button" onClick={() => screen.stop.current?.()} title={t('player:stop')} aria-description={t('player:stop')}>{label}</button>
    : label;
  const groups = workTerms(item);
  return <div className="detail-summary">
    <Artwork url={poster} variant="card" frameClassName="detail-poster-frame" className="detail-poster" />
    <div className="detail-body">
      <header className="detail-title">
        {context && <p className="library-context" dir="auto">{returnLink(context)}</p>}
        <h1 ref={heading} tabIndex={-1} lang={'titleLanguage' in item ? item.titleLanguage : undefined} dir="auto">
          {returnLink(<Artwork url={settings?.logoAsTitle ? item.logoUrl : undefined} variant="logo" alt={item.title} fallback={item.title} />)}
        </h1>
        {!!(info.length || rating || badges.length || remaining || ends) && <div className="detail-metadata">
          {!!(info.length || rating) && <div className="detail-facts">
            {info.map((value, i) => <bdi key={i}>{value}</bdi>)}
            {rating && <bdi className="detail-rating"><span aria-hidden="true">★</span>
              <span className="sr-only">{t('catalog:rating')} </span>{rating}</bdi>}
          </div>}
          {!!badges.length && <div className="technical-badges">{badges.map(badge => <span key={badge} className="mm-spec-tag">{badge}</span>)}</div>}
          {movie && (remaining || ends) && <div className="detail-progress">
            {remaining && <><progress value={movie.position} max={movie.duration} aria-label={remaining} /><span>{remaining}</span></>}
            {ends && <span className="detail-end-time"><Icon name="clock" size={14} />{t('library:endsAt', { time: ends })}</span>}
          </div>}
        </div>}
      </header>
      {children}
      <Synopsis text={item.overview} language={'overviewLanguage' in item ? item.overviewLanguage : undefined} />
      {!!groups.length && <dl className="detail-credits" onKeyDown={moveInGrid}>
        {groups.map(({ kind, label, terms }) => <div key={kind}>
          <dt>{t(label)}</dt>
          <dd className={'detail-' + kind + 's'}>
            {terms.map(({ term, available }) => works && available ?
              <button type="button" className="detail-term" key={term.name} data-detail-entry={kind + ':' + term.name}
                aria-haspopup="dialog" aria-description={t(label)} onClick={() => works.select({ term })}><bdi>{term.name}</bdi></button>
              : <bdi key={term.name}>{term.name}</bdi>)}
          </dd>
        </div>)}
      </dl>}
    </div>
  </div>;
}

function Synopsis({ text, language }: { text: string; language?: string }) {
  const t = useMessages(), paragraph = useRef<HTMLParagraphElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [expanded, expand] = useState(false);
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

export function seasonLabel(t: ReturnType<typeof useMessages>, number?: number, fallback?: string) {
  return number === 0 ? t('library:special') : number !== undefined ?
    t('library:seasonNumber', { number }) : fallback || t('library:episodes');
}

function seasonName(t: ReturnType<typeof useMessages>, season: SourceSeasonEntry, series: string) {
  const title = season.name.trim();
  const number = season.number;
  const label = seasonLabel(t, number, title);
  const seriesTrimmed = series.trim();
  let rest = seriesTrimmed && title.startsWith(seriesTrimmed) ? title.slice(seriesTrimmed.length).trim() : title;
  rest = rest.replace(/^[-–—:：·]\s*/, '');
  const compactLabel = label.replace(/\s/g, '');
  if (compactLabel) {
    const escaped = [...compactLabel].map(ch => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
    rest = rest.replace(new RegExp('^' + escaped, 'i'), '').trim();
  }
  rest = rest.replace(/^(?:season\s*\d+|第\s*\d+\s*季|specials?|特别篇)\s*/i, '');
  rest = rest.match(/^[（(【\[](.+)[）)】\]]$/)?.[1]?.trim() ?? rest.replace(/^[-–—:：·]\s*/, '').trim();
  const generic = !rest || rest === seriesTrimmed || rest === season.id || rest.replace(/\s/g, '') === compactLabel ||
    /^(?:season\s*\d+|第\s*\d+\s*季|specials?|特别篇)$/i.test(rest);
  return { label, caption: generic ? '' : rest };
}

function seasonFacts(t: ReturnType<typeof useMessages>, season: SourceSeasonEntry) {
  return [season.year, season.episodeCount !== undefined && t('library:episodeCount', { count: season.episodeCount })].filter(Boolean).join(' · ');
}

export function Seasons({ title, seasons, poster, busy, select }: {
  title: string; seasons: readonly SourceSeasonEntry[]; poster?: string; busy?: boolean; select(id: string): void;
}) {
  const t = useMessages();
  if (!seasons.length) return <p>{t('library:noEpisodes')}</p>;
  return <section className="extra-row season-grid">
    <h2>{t('catalog:seasons')}</h2>
    <div className="season-cards" onKeyDown={moveInGrid}>{seasons.map(season => {
      const { label, caption } = seasonName(t, season, title);
      const facts = seasonFacts(t, season);
      return <button key={season.id} className="season-card" type="button" disabled={busy}
        data-detail-entry={season.id} onClick={() => select(season.id)}>
        <span className="season-art">
          <Artwork lazy url={season.posterUrl ?? poster ?? season.thumbUrl} fallback={<Icon name="tv" size={28} />} />
          <CardFlag played={season.played} unplayedCount={season.unplayedCount} />
        </span>
        <span className="season-label">
          <HoverTitle>{[label, caption].filter(Boolean).join(' · ')}</HoverTitle>
          {facts && <small>{facts}</small>}
          {season.overview && <span aria-hidden="true" className="clamped" dir="auto">{season.overview}</span>}
        </span>
        <Icon name="chevron-right" size={18} />
      </button>;
    })}</div>
  </section>;
}

export function SeasonHeading({ series, season, count, heading, children }: {
  series: LibrarySeries | SourceCatalogDetail; season: SourceSeasonEntry; count?: number; heading: RefObject<HTMLHeadingElement | null>; children?: ReactNode;
}) {
  const t = useMessages(), { label, caption } = seasonName(t, season, series.title);
  const facts = seasonFacts(t, { ...season, episodeCount: count ?? season.episodeCount });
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
  entry: LibraryEpisode; season?: number; busy: boolean; spoilerBlur?: boolean; open?(trigger: HTMLButtonElement): void; reveal?(): Promise<LibraryMovie>;
}) {
  const t = useMessages(), [visible, show] = useState<LibraryMovie>();
  const [unblurred, setUnblurred] = useState(false);
  const [expanded, expand] = useState(false);
  const [error, fail] = useState(false), [pending, load] = useState(false);
  const { episodeNumber, episodeNumberEnd } = entry;
  const code = formatEpisodeTag(t, { episodeNumber, episodeNumberEnd });
  const prefix = entry.seasonNumber === 0 && season !== 0 ? t('library:special') : '';
  const title = episodeTitle(entry, code, formatEpisodeTag(t, entry));
  const name = [prefix, code, title].filter(Boolean).join(' · ');
  const numbered = code && title && !prefix;
  const time = !entry.missing && entry.duration > 0 ? formatPlaybackTime(entry.duration) : '';
  const row = visible ?? entry;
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
      <span className="episode-image"><Artwork lazy url={row.thumbUrl ?? row.posterUrl} fallback={!numbered && <Icon name="film" />} />
        {(numbered || time) && <span className="episode-caption">
          {numbered && <span>{code}</span>}
          {time && <time dir="ltr">{time}</time>}
        </span>}
        {entry.duration > 0 && entry.position > 0 && <span className="card-progress"
          style={{ width: Math.min(100, 100 * entry.position / entry.duration) + '%' }} />}</span>
      <span className="episode-body"><strong dir="auto">{numbered ? title : name}</strong> {entry.played && <Icon name="check" size={16} />}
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
      void reveal().then(show, () => fail(true)).finally(() => load(false));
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
  const seen = new Set<string>();
  const links = trailers?.filter(entry => {
    try {
      const url = new URL(entry.url);
      if (url.protocol !== 'https:' || url.username || url.password) return false;
      const key = url.toString();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    } catch { return false; }
  });
  if (!links?.length) return null;
  const untitledCount = links.filter(entry => !entry.title?.trim()).length;
  let untitledIndex = 0;
  return <section className="trailer-links">
    <h2>{t('library:trailers')}</h2>
    {links.map((entry, index) => {
      const custom = entry.title?.trim();
      const label = custom || (untitledCount > 1 ? `${t('library:externalTrailer')} ${++untitledIndex}` : t('library:externalTrailer'));
      return <a key={index} target="_blank" rel="noopener noreferrer" href={entry.url}>
        <Icon name="external" size={15} /><bdi>{label}</bdi></a>;
    })}
  </section>;
}

function trackRows(tracks: readonly SourceTrackSummary[], t: ReturnType<typeof useMessages>) {
  const rows = tracks.map(track => ({ track, ...describeTrack(track) }));
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
  const mixed = tracks.some(item => item.external) && tracks.some(item => !item.external);
  return rows.map(({ track, label: name, detail }) => {
    const label = counts.get(name)! > 1 ? name + ' · ' + t('player:numberedTrack', { number: track.index }) : name;
    const flags = [mixed && track.external && t('library:externalTrack'), track.default && t('home:default')]
      .filter(Boolean).join(' · ');
    return { value: track.index, label, detail, flags, preferred: track.default };
  });
}

function trackOptions(tracks: readonly SourceTrackSummary[], t: ReturnType<typeof useMessages>) {
  const rows = trackRows(tracks, t);
  const options = rows.map(({ value, label, detail, flags }) => ({ value, label, subtitle: [detail, flags].filter(Boolean).join(' · ') }));
  const fallback = rows.find(row => row.preferred) ?? (tracks[0]?.kind === 'audio' ? rows[0] : undefined);
  return [{ value: -2, label: t('common:automatic'), subtitle: fallback?.label, triggerLabel: fallback?.label },
    ...(tracks[0]?.kind === 'subtitle' ? [{ value: -1, label: t('common:off') }] : []), ...options];
}

export function TrackPicker({ movie, value, change, disabled }: {
  movie: LibraryMovie; value: Preselection; change(selection: Preselection): void; disabled: boolean;
}) {
  const edition = editionFor(movie), t = useMessages();
  const audio = edition?.tracks?.filter(track => track.kind === 'audio') ?? [];
  const subtitles = edition?.tracks?.filter(track => track.kind === 'subtitle') ?? [];
  if (!audio.length && !subtitles.length) return null;
  return <div className="detail-tracks">
    {audio.length === 1 ? <span className="edition-label" title={displayTrack(audio[0]!)}>
      <Icon name="volume" size={16} /><span><span className="sr-only">{t('player:audioTrack')} </span>
        {describeTrack(audio[0]!).label}</span>
    </span> : audio.length > 1 &&
      <ChoiceMenu<number> label={t('player:audioTrack')} hideLabel triggerIcon="volume" value={value.audio ?? -2} disabled={disabled}
        choices={trackOptions(audio, t)}
        onChange={audio => change({ audio: audio === -2 ? undefined : audio })} />}
    {subtitles.length > 0 && <ChoiceMenu<number> label={t('player:subtitles')} hideLabel triggerIcon="subtitles" value={value.subtitle ?? -2} disabled={disabled}
      choices={trackOptions(subtitles, t)}
      onChange={subtitle => change({ subtitle: subtitle === -2 ? undefined : subtitle })} />}
  </div>;
}

export function formatEpisodeTag(t: ReturnType<typeof useMessages>, item: { seasonNumber?: number; episodeNumber?: number; episodeNumberEnd?: number }) {
  const { seasonNumber, episodeNumber, episodeNumberEnd } = item;
  if (seasonNumber !== undefined && episodeNumber !== undefined) {
    if (episodeNumberEnd !== undefined && episodeNumberEnd > episodeNumber) {
      return t('library:episodeRange', { season: seasonNumber, episode: episodeNumber, end: episodeNumberEnd });
    }
    return t('library:episodeCode', { season: seasonNumber, episode: episodeNumber });
  }
  if (episodeNumber !== undefined) return t('library:episodeNumber', {
    episode: episodeNumberEnd !== undefined && episodeNumberEnd > episodeNumber ? episodeNumber + '–' + episodeNumberEnd : episodeNumber,
  });
  return '';
}

export function useCompactEpisodeNav() {
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 519px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 519px)');
    const onChange = () => setCompact(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return compact;
}

function useCenteredCurrentFocus(open: boolean, listRef: RefObject<HTMLDivElement | null>, depKey: string) {
  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const scroller = list?.closest<HTMLElement>('.anchored-popover-body');
    const target = list?.querySelector<HTMLButtonElement>('button[aria-current="true"]:enabled')
      ?? list?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    if (target && scroller) {
      scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        - (scroller.clientHeight - target.offsetHeight) / 2;
      target.focus({ preventScroll: true });
      return observeScrollEdges(scroller);
    }
  }, [open, listRef, depKey]);
}

function useResolvedEpisodeContext(open: boolean, initialContext?: EpisodeContext, load?: () => Promise<EpisodeContext | undefined>) {
  const [loaded, setLoaded] = useState<EpisodeContext | null>();
  useEffect(() => {
    if (!open || initialContext || !load) return;
    let live = true;
    setLoaded(undefined);
    void load().then(context => { if (live) setLoaded(context ?? null); },
      () => { if (live) setLoaded(null); });
    return () => { live = false; };
  }, [open, initialContext, load]);
  return initialContext ?? loaded;
}

export function SeriesSeasonSplitNav<T extends SourceSeasonEntry>({ seriesTitle, seasons, currentSeasonId, busy, onBack, selectSeason }: {
  seriesTitle: string;
  seasons: readonly T[];
  currentSeasonId: string;
  busy: boolean;
  onBack(): void;
  selectSeason(season: T): void;
}) {
  const t = useMessages();
  const trigger = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useCenteredCurrentFocus(open && seasons.length > 0, listRef, `${currentSeasonId}:${seasons.length}`);

  const backLabel = t('library:musicBack') + ' · ' + seriesTitle;
  return <div className="detail-split-pill detail-parent-split">
    <button type="button" className="secondary detail-back" data-parent disabled={busy}
      aria-label={backLabel} title={backLabel} onClick={onBack}>
      <Icon name="back" /><span className="sr-only">{seriesTitle}</span>
    </button>
    <button ref={trigger} type="button" className="secondary detail-season-picker"
      disabled={busy || !seasons.length} aria-haspopup="dialog" aria-expanded={open} title={seriesTitle}
      onClick={() => setOpen(prev => !prev)}
      onKeyDown={event => {
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && seasons.length && !busy) {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span>{seriesTitle}</span><Icon name="down" size={14} />
    </button>
    {open && <AnchoredPopover trigger={trigger} align="start" width={268} maxHeight={340} sheetOnCompact={false}
      title={seriesTitle} hideHeader className="season-episode-popover" onClose={() => setOpen(false)}>
      <div ref={listRef} className="season-episode-list">
        {seasons.length ? seasons.map(entry => {
          const { label: sLabel, caption } = seasonName(t, entry, seriesTitle);
          const isCurrent = entry.id === currentSeasonId;
          return <button key={entry.id} type="button"
            className="anchored-popover-item season-episode-item"
            data-played={!isCurrent && entry.played || undefined}
            aria-current={isCurrent ? 'true' : undefined}
            disabled={busy}
            onClick={() => {
              setOpen(false);
              if (!isCurrent) selectSeason(entry);
            }}>
            {caption ? <>
              <span className="season-ep-code">{sLabel}</span>
              <span className="season-ep-title" dir="auto">{caption}</span>
            </> : <span className="season-ep-title" dir="auto">{sLabel}</span>}
            {isCurrent && <Icon name="check" size={16} />}
          </button>;
        }) : <p role="status" className="season-episode-status">{t('library:noEpisodes')}</p>}
      </div>
    </AnchoredPopover>}
  </div>;
}

export function SeasonSplitBackNav({ label, backToWork, current, compact, initialContext, load, busy, onBack, selectSeason }: {
  label: string;
  backToWork?: boolean;
  current: LibraryMovie;
  compact: boolean;
  initialContext?: EpisodeContext;
  load?: () => Promise<EpisodeContext | undefined>;
  busy: boolean;
  onBack(): void;
  selectSeason(detail: LibrarySeries, season: ReturnType<typeof detailSeasons>[number]): void;
}) {
  const t = useMessages();
  const trigger = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const resolved = useResolvedEpisodeContext(open, initialContext, load);
  const seasons = useMemo(() => resolved ? detailSeasons(resolved.detail, resolved.episodes) : [], [resolved]);

  useEffect(() => { if (compact) setOpen(false); }, [compact]);
  useCenteredCurrentFocus(open && seasons.length > 0, listRef, `${current.id}:${seasons.length}`);

  const backLabel = backToWork ? t('library:musicBack') : t('library:musicBack') + ' · ' + label;
  if (compact) {
    return <button type="button" className="secondary detail-back" data-parent data-compact-back disabled={busy}
      aria-label={backLabel} title={backLabel} onClick={onBack}>
      <Icon name="back" /><span className="sr-only">{label}</span>
    </button>;
  }
  return <div className="detail-split-pill detail-parent-split">
    <button type="button" className="secondary detail-back" data-parent disabled={busy}
      aria-label={backLabel} title={backLabel} onClick={onBack}>
      <Icon name="back" /><span className="sr-only">{label}</span>
    </button>
    <button ref={trigger} type="button" className="secondary detail-season-picker"
      disabled={busy || !load} aria-haspopup="dialog" aria-expanded={open} title={label}
      onClick={() => setOpen(prev => !prev)}
      onKeyDown={event => {
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && load && !busy) {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span>{label}</span>{load && <Icon name="down" size={14} />}
    </button>
    {open && <AnchoredPopover trigger={trigger} align="start" width={268} maxHeight={340} sheetOnCompact={false}
      title={label} hideHeader className="season-episode-popover" onClose={() => setOpen(false)}>
      <div ref={listRef} className="season-episode-list">
        {resolved ? (seasons.length ? seasons.map(entry => {
          const { label: sLabel, caption } = seasonName(t, entry, resolved.detail.title);
          const isCurrent = resolved.seasonId ? entry.id === resolved.seasonId
            : (entry.number !== undefined && entry.number === current.seasonNumber) || seasons.length === 1;
          return <button key={entry.id} type="button"
            className="anchored-popover-item season-episode-item"
            data-played={!isCurrent && entry.played || undefined}
            aria-current={isCurrent ? 'true' : undefined}
            disabled={busy}
            onClick={() => {
              setOpen(false);
              selectSeason(resolved.detail, entry);
            }}>
            {caption ? <>
              <span className="season-ep-code">{sLabel}</span>
              <span className="season-ep-title" dir="auto">{caption}</span>
            </> : <span className="season-ep-title" dir="auto">{sLabel}</span>}
            {isCurrent && <Icon name="check" size={16} />}
          </button>;
        }) : <p role="status" className="season-episode-status">{t('library:noEpisodes')}</p>)
          : <p role="status" className="season-episode-status">{t(resolved === null ? 'library:requestError' : 'library:loading')}</p>}
      </div>
    </AnchoredPopover>}
  </div>;
}

export function EpisodeSplitNextNav({ label, current, compact, canAdvance, nextTitle, initialContext, load, busy, onNext, selectEpisode }: {
  label: string;
  current: LibraryMovie;
  compact: boolean;
  canAdvance: boolean;
  nextTitle: string;
  initialContext?: EpisodeContext;
  load?: () => Promise<EpisodeContext | undefined>;
  busy: boolean;
  onNext(): void;
  selectEpisode(choice: EpisodeContext & { next: LibraryEpisode }): void;
}) {
  const t = useMessages();
  const trigger = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const resolved = useResolvedEpisodeContext(open, initialContext, load);

  useCenteredCurrentFocus(open && !!resolved?.episodes.length, listRef, `${current.id}:${resolved?.episodes.length ?? 0}`);

  if (compact && !load && !canAdvance) return null;
  const pickerLabel = compact ? t('player:selectEpisode') : label;
  return <div className="detail-split-pill detail-episode-split">
    {(!compact || load) && <button ref={trigger} type="button" className="secondary detail-episode-picker"
      disabled={busy || !load} aria-haspopup="dialog" aria-expanded={open} title={t('player:selectEpisode') + ' · ' + label}
      onClick={() => setOpen(prev => !prev)}
      onKeyDown={event => {
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && load && !busy) {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span>{pickerLabel}</span>{load && <Icon name="down" size={14} />}
    </button>}
    {canAdvance && <button type="button" className="secondary detail-next"
      aria-label={t('library:nextEpisode')} title={nextTitle} disabled={busy} onClick={onNext}>
      <Icon name="next" size={18} />
    </button>}
    {open && <AnchoredPopover trigger={trigger} align={compact ? 'end' : 'start'} width={352} maxHeight={400} sheetOnCompact={false}
      title={t('player:selectEpisode')} hideHeader className="season-episode-popover" onClose={() => setOpen(false)}>
      <div ref={listRef} className="season-episode-list">
        {resolved ? (resolved.episodes.length ? resolved.episodes.map(entry => {
          const code = formatEpisodeTag(t, { episodeNumber: entry.episodeNumber, episodeNumberEnd: entry.episodeNumberEnd });
          const epTitle = entry.spoilerHidden ? '' : episodeTitle(entry, code, formatEpisodeTag(t, entry));
          const isCurrent = entry.id === current.id;
          return <button key={entry.id} type="button"
            className="anchored-popover-item season-episode-item"
            data-played={!isCurrent && entry.played || undefined}
            aria-current={isCurrent ? 'true' : undefined}
            disabled={busy || entry.missing}
            onClick={() => {
              setOpen(false);
              if (!isCurrent) selectEpisode({ ...resolved, next: entry });
            }}>
            {code && <span className="season-ep-code">{code}</span>}
            <span className="season-ep-title" dir="auto">{epTitle || (!code && !entry.spoilerHidden && entry.title)}</span>
            {isCurrent && <Icon name="check" size={16} />}
          </button>;
        }) : <p role="status" className="season-episode-status">{t('library:noEpisodes')}</p>)
          : <p role="status" className="season-episode-status">{t(resolved === null ? 'library:requestError' : 'library:loading')}</p>}
      </div>
    </AnchoredPopover>}
  </div>;
}

function PersonProfile({ person }: { person: NonNullable<ReturnType<typeof useExtra>['person']> }) {
  const { formatLocale } = useDeviceFormats(), t = useMessages();
  const time = Date.parse(person.birthDate?.slice(0, 10) ?? '');
  const born = Number.isFinite(time) && time > Date.UTC(1500, 0) ? t('library:born', {
    date: new Intl.DateTimeFormat(formatLocale, { dateStyle: 'medium', timeZone: 'UTC' }).format(time),
  }) : undefined;
  const facts = [born, person.birthplace].filter(Boolean).join(' · ');
  return <>
    {facts && <p className="person-facts" dir="auto">{facts}</p>}
    {person.overview && <Synopsis text={person.overview} />}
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
      ?? row?.querySelector('button') ?? row?.closest('dialog')?.querySelector<HTMLButtonElement>('.person-header button');
    if (target && target.getClientRects().length && (document.activeElement === document.body || row?.contains(document.activeElement))) {
      target.scrollIntoView({ block: 'nearest' });
      target.focus({ preventScroll: true });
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
  if (!works.length && !page.failed && !page.more && !page.busy) return null;
  const count = page.more || page.busy ? page.total : works.length;
  const label = <>{t(series ? 'library:shows' : 'library:movies')}
    {count != null && count > 0 && !page.failed && <small>{formatNumber(count, formatLocale)}</small>}</>;
  return <section className="credit-group">
    <h3>{viewAll && works.length ? <button className="credit-all" type="button" data-detail-entry={kind} onClick={event => viewAll(kind, event.currentTarget)}>
      {label}<span>{t('library:viewAllCredits')}<Icon name="chevron-right" size={16} /></span>
    </button> : label}</h3>
    <ul className="credit-grid" onKeyDown={moveInGrid} data-preview={!!viewAll || undefined}>
      {(viewAll ? works.slice(0, 6) : works).map(entry => {
        const years = entry.year && entry.endYear && entry.endYear > entry.year ? entry.year + '–' + entry.endYear : entry.year;
        return <li key={entry.id} data-detail-entry={kind + ':' + entry.id}>
          <BrowseCard title={entry.title} lang={entry.titleLanguage} subtitle={years} poster={entry.posterUrl ?? entry.thumbUrl}
            fallback={series ? 'tv' : 'film'} played={entry.played} busy={!!entry.missing} open={button => choose(entry, button)} />
        </li>;
      })}
    </ul>
    <CreditMore page={page} preview={!!viewAll} />
  </section>;
}

function WorksDialog({ source, slotId, itemId, visit, open, discovery }: {
  discovery?: CreditKind; visit: WorkVisit;
  source: Source; slotId: string; itemId: string; open: Open;
}) {
  const { person, term } = visit;
  const navigation = useContext(WorkNavigation)!;
  const attempt = useRef<{ controller: AbortController; trigger: HTMLButtonElement }>(undefined);
  useLayoutEffect(() => () => attempt.current?.controller.abort(), []);
  function reset() {
    attempt.current?.controller.abort();
    attempt.current = undefined;
    if (navigation.error) navigation.clearError();
  }
  function close() { reset(); navigation.select(); }
  const t = useMessages(), [show, setShow] = useState(visit.show);
  const { id, name, movies, series, loading, empty } = useCredits(source.video, slotId, itemId, visit);
  const selectedSeries = useMemo(() => show && { seriesId: show.id }, [show]);
  const episodes = useExtra(source.video, slotId, id, 'filmography', !!show, selectedSeries, visit.episodes);
  const [category, setCategory] = useState(visit.category);
  const header = useRef<HTMLElement>(null);
  const positions = useRef(new Map(visit.positions));
  const depth = Number(!!category) + Number(!!show);
  const blur = useVideoPreferences(source, false).spoilerBlur.value === 'true';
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
    navigation.remember({ ...visit, category, show, positions: positions.current,
      movies: movies.snapshot, series: series.snapshot, episodes: episodes.snapshot });
    const controller = new AbortController();
    attempt.current = { controller, trigger };
    open(entry, trigger, controller.signal);
  }
  function back() {
    reset();
    if (navigation.busy) return;
    if (show) setShow(undefined);
    else if (category) setCategory(undefined);
    else navigation.select();
  }
  return <Modal title={name} className={person ? 'person-modal' : 'person-modal term-modal'} hideTitle dismissOnBackdrop={close} onCancel={back}>
    <header className="person-header" ref={header}>
      <button className="secondary detail-action" aria-label={t('library:musicBack')} onClick={back}><Icon name="back" /></button>
      {person && <span className="person-art"><Artwork variant="avatar" url={person.imageUrl} fallback={<Icon name="user" size={32} />} /></span>}
      <div><h2 dir="auto">{name}</h2>
        {show ? <p>{t('library:episodeCredits')}</p> : person?.role && <p dir="auto">{creditRole(t, person.role)}</p>}
      </div>
    </header>
    <div hidden={!!show || !!category}>
      {movies.person && <PersonProfile person={movies.person} />}
      {(term || discovery || !empty || loading) && <div className="filmography">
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
    {navigation.busy && <p className="catalog-pending" role="status">{t('library:loading')}</p>}
    {navigation.error && <div role="alert" className="catalog-notice">
      <span>{navigation.error}</span>
      <button className="secondary" onClick={() => attempt.current?.trigger.click()}>{t('common:retry')}</button>
    </div>}
  </Modal>;
}

function MoreVideos({ source, slotId, id, kind, open, title, optional }: {
  source: Source; slotId: string; id: string; kind: SourceVideoExtra; open: Open; title: string; optional?: boolean;
}) {
  const t = useMessages(), rows = useContext(WorkNavigation)?.rows;
  const page = useExtra(source.video, slotId, id, kind, true, undefined, rows?.get(kind));
  // Restore loaded rows with the detail so the scroll range exists before focus is restored.
  useLayoutEffect(() => {
    if (page.snapshot) rows?.set(kind, page.snapshot);
  }, [rows, kind, page.snapshot]);
  if (!page.entries.length && (optional || !page.failed && !page.busy)) return null;
  return <section className="extra-row" data-detail-row={kind}>
      <div className="extra-heading">
        <h2>{title}</h2>
        {page.busy && <span role="status">{t('library:loading')}</span>}
        {page.more && <button className="secondary" onClick={page.load}>{t(page.failed ? 'common:retry' : 'home:more')}</button>}
      </div>
      {page.failed && <p role="alert">{t('library:requestError')}</p>}
      {!page.entries.length && !page.busy && !page.failed && page.total === 0 && <p>{t('home:noResults')}</p>}
      {!!page.entries.length && <CatalogRail count={page.entries.length}>
        {page.entries.map((entry, i) => {
          const info = entry.kind === 'episode' ? [entry.seriesName, formatEpisodeTag(t, entry)].filter(Boolean).join(' · ') : entry.year;
          return <button key={entry.id + i} data-detail-entry={kind + ':' + entry.id} disabled={entry.missing} onClick={event => open(entry, event.currentTarget)}>
            <span className="extra-thumb">
              <Artwork lazy variant="card" url={entry.thumbUrl ?? entry.posterUrl} fallback={<Icon name={entry.kind === 'track' ? 'music' : 'film'} />} />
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
  if (!slotId && !discovery) return null;
  const props = slotId && !discovery ? { source, slotId, id: item.id, open } : undefined;
  const edition = 'versions' in item ? editionFor(item) : undefined;
  return <>
    {props && edition && (edition.partCount ?? 0) > 1 && <MoreVideos {...props} id={edition.id} kind="parts" title={t('library:parts')} />}
    {props && item.trailerCount ? <MoreVideos {...props} kind="trailers" title={t('library:trailers')} />
      : <TrailerLinks trailers={item.remoteTrailers} />}
    {props && !!item.featureCount && <MoreVideos {...props} kind="features" title={t('library:extras')} />}
    {props && enabled && <MoreVideos {...props} kind="themes" optional title={t('library:themes')} />}
    <CastList people={item.people} select={works && slotId ? person => works.select({ person }) : undefined} />
    {slotId && works?.visit && <WorksDialog source={source} slotId={slotId} itemId={item.id} discovery={discovery} visit={works.visit} open={open} />}
    {props && enabled && <MoreVideos {...props} kind="similar" optional title={t('library:similar')} />}
  </>;
}

export function TechnicalInfo({ movie, source }: { movie: LibraryMovie; source: Source }) {
  const t = useMessages(), [dialog, show] = useState(false);
  const { formatLocale } = useDeviceFormats();
  const preference = useVideoPreferences(source, false).showMedia;
  const edition = editionFor(movie);
  if (!edition) return null;
  const info = [edition.container?.toUpperCase(), edition.videoCodec?.toUpperCase(),
    edition.width && edition.height && formatMeasurement(edition.width, formatLocale) + ' × ' + formatMeasurement(edition.height, formatLocale), diagnosticValue('color', edition.dynamicRange),
    edition.bitrate && formatMeasurement(edition.bitrate / 1000000, formatLocale, 1) + ' Mbps'].filter(Boolean).join(' · ');
  if (!info && !edition.tracks?.length) return null;
  const content = <div className="media-info">
    {info && <p>{info}</p>}
    {(['audio', 'subtitle'] as const).map(kind => {
      const tracks = edition.tracks?.filter(track => track.kind === kind);
      if (!tracks?.length) return null;
      const rows = trackRows(tracks, t);
      const shared = rows.length > 1 && rows.every(row => row.detail === rows[0]!.detail) ? rows[0]!.detail : undefined;
      return <section key={kind}>
        <h3><Icon name={kind === 'audio' ? 'volume' : 'subtitles'} size={16} />
          {t(kind === 'audio' ? 'library:techAudio' : 'library:techSubtitle')}<span>{tracks.length}</span>
          {shared && <bdi>{shared}</bdi>}
        </h3>
        <ul>{rows.map(({ value, label, detail, flags }) => {
          const note = [!shared && detail, flags].filter(Boolean).join(' · ');
          return <li key={value}><bdi>{label}</bdi>{note && <small dir="auto">{note}</small>}</li>;
        })}</ul>
      </section>;
    })}
  </div>;
  return preference.value === 'true' ? <section className="extra-row"><h2>{t('library:mediaInfo')}</h2>{content}</section>
    : <><button className="secondary" onClick={() => show(true)}>{t('library:mediaInfo')}</button>
      {dialog && <Modal title={t('library:mediaInfo')} onCancel={() => show(false)}>
        {content}<button className="secondary" onClick={() => show(false)}>{t('common:close')}</button>
      </Modal>}</>;
}

type Sequence = { playing: LibraryMovie; steps: VideoStep[]; index: number; serial: number };
export function EditionPlayer({ movie, settings, source, release, disabled, playback, autoplay, selection, stopped, active,
  versionRecovery, children, onNext, renderEpisodes, receiverServer, seriesLogo, onSyncPlay }: {
  children(action: ReactNode, source: Source): ReactNode;
  movie: LibraryMovie; source: Source; settings?: SourceDisplaySettings; selection: Preselection;
  versionRecovery?: ReactNode;
  release: RefObject<((continueEpisode?: boolean) => Promise<boolean>) | null>; disabled: boolean; playback?: LibraryPlaybackBackend;
  autoplay: boolean; stopped(completed: boolean): void; active(playing: boolean): void;
  onNext?(): void; onSyncPlay?(): void; receiverServer?: string; seriesLogo?: string;
  renderEpisodes?(close: (resumeCurrent: boolean) => void): ReactNode;
}) {
  const cinema = useVideoPreferences(source, false).cinema;
  const { automatic } = useDevicePreferences();
  const [sequence, play] = useState<Sequence>(), [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ stage: string; retry(): void; position: number }>();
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
    if (button && (document.activeElement === document.body || document.activeElement === button.closest('dialog'))) {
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

  async function begin(at: number, mode: 'all' | 'main' | 'skip' = 'all', next?: { steps: VideoStep[]; index: number }) {
    preparePlaybackAudio();
    // Overlap engine startup with playback negotiation only once playback is requested.
    if (!playback && !movie.protectedContent && editionFor(movie)?.container?.toLowerCase() === 'mkv')
      void loadPlaybackDecoder().catch(() => {});
    const serial = ++request.current;
    setBusy(true); setProblem(undefined);
    try {
      const steps = next?.steps ?? await videoPlan(source.video, movie, at, cinema.value === 'true' && mode === 'all', mode === 'main');
      if (serial !== request.current) return;
      const index = next?.index ?? 0;
      const playing = await resolveVideoStep(source.video, movie, steps[index]!);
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
        const stage = next ? next.steps[next.index]?.role === 'intro' ? 'intros' : 'parts' : reason instanceof Error ? reason.message : '';
        setProblem({ stage, retry: () => void begin(at, mode, next), position: at });
      }
    } finally { if (serial === request.current) setBusy(false); }
  }
  useEffect(() => {
    if (!autoplay || once.current || !cinema.loaded || movie.missing) return;
    let live = true;
    queueMicrotask(() => { if (live) { once.current = true; void begin(position); } });
    return () => { live = false; };
  }, [autoplay, cinema.loaded, position, movie.missing]);

  if (movie.missing) return children(<p>{t('library:missing')}</p>, source);
  if (sequence) {
    const { playing, steps, index, serial } = sequence;
    const main = steps[index]?.role === 'main';
    return children(<div className="detail-playing">
      {!main && <h2 dir="auto">{playing.title}</h2>}
      <LibraryMoviePlayer key={serial} movie={playing} autoplay source={source} release={pending} disabled={disabled}
        receiverServer={main ? receiverServer : undefined} onNext={main ? onNext : undefined} seriesLogo={main ? seriesLogo : undefined}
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
    {children(<div className="detail-start">
      <button ref={start} className="start primary" type="button" disabled={busy || disabled || !cinema.loaded} onClick={() => void begin(position)}
        aria-label={t(movie.position > 0 ? 'library:resume' : 'player:start')}
        aria-description={movie.position > 0 ? t('library:resumeDevice', { time: formatPlaybackTime(movie.position) }) : undefined}>
        <Icon name="play" /><span>{movie.position > 0
          ? t('library:resumeDevice', { time: formatPlaybackTime(movie.position) }) : t('player:start')}</span>
      </button>
      {movie.position > 0 && <button className="secondary" disabled={busy || disabled || !cinema.loaded} onClick={() => void begin(0)}>
        {t('library:startOver')}</button>}
      {busy && <p role="status">{t('library:loading')}</p>}
    </div>, source)}
    {problem && <Modal alert title={t(problem.stage === 'parts' ? 'library:partsUnavailable' :
      problem.stage === 'intros' ? 'library:introsUnavailable' : 'library:requestError')} onCancel={() => setProblem(undefined)}>
      <button className="primary" onClick={problem.retry}>{t('common:retry')}</button>
      {problem.stage === 'parts' && <button className="secondary" onClick={() => void begin(problem.position, 'main')}>{t('library:playHere')}</button>}
      {problem.stage === 'intros' && <button className="secondary" onClick={() => void begin(problem.position, 'skip')}>{t('library:noIntro')}</button>}
      <button className="secondary" onClick={() => setProblem(undefined)}>{t('common:cancel')}</button>
    </Modal>}
    {!movie.spoilerHidden && movie.chapters.length > 0 && <section className="extra-row chapter-row">
      <h2>{t('library:showChapters')}</h2>
      <CatalogRail count={movie.chapters.length}>
        {movie.chapters.map((chapter, i) => <button key={i} disabled={busy || disabled}
          aria-current={movie.position > 0 && movie.position < movie.duration && movie.position >= chapter.start &&
            movie.position < (movie.chapters[i + 1]?.start ?? movie.duration) || undefined}
          aria-label={t('library:jumpTo', { time: formatPlaybackTime(chapter.start) })} onClick={() => void begin(chapter.start, 'skip')}>
          <span dir="auto" title={chapter.title}>{chapter.title || String(i + 1)}</span>
          <time>{formatPlaybackTime(chapter.start)}</time>
        </button>)}
      </CatalogRail>
    </section>}
  </>;
}
