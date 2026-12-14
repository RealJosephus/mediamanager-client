import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { diagnosticValue, formatMeasurement, formatPlaybackTime } from '@mediamanager/i18n';
import { displayTrack, editionFor, finishTime, mediaBadges, resolveVideoStep, resumeAt, useExtra,
  useVideoPreferences, videoPlan, type Preselection, type VideoStep } from '@mediamanager/app-state/video';
import type { SourceDisplaySettings, SourceMediaCard, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, openLibrarySource } from './library-source';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { ChoiceMenu } from './selection-controls';
import { Modal, useModal } from './modal';
import { Icon } from './icon';
import './video-detail.css';

type Source = ReturnType<typeof openLibrarySource>;
type Item = LibraryMovie | LibrarySeries;
type Open = (card: SourceMediaCard, button: HTMLButtonElement) => void;

export function DetailSheet({ children, name, tools, busy, depth }: { depth: number; children: ReactNode; name: string; tools: ReactNode; busy: boolean }) {
  const panel = useRef<HTMLDialogElement>(null);
  useModal(panel, undefined, true, 'detail', depth);
  function back() {
    const node = panel.current;
    if (!node || busy) return;
    const stop = node.querySelector<HTMLButtonElement>('.controls [aria-keyshortcuts="MediaStop"]');
    if (stop) { stop.click(); return; }
    node.querySelector<HTMLButtonElement>('.detail-back')?.click();
  }
  return <dialog ref={panel} className="detail-sheet" aria-label={name} onCancel={event => {
    event.preventDefault();
    if (!document.fullscreenElement) back();
  }} onClick={event => { if (event.target === panel.current) back(); }}>
    <div className="detail-scroll">
      <div className="detail-tools">{tools}</div>
      {children}
    </div>
  </dialog>;
}

function Artwork({ url, alt = '', className, fallback }: { url?: string; alt?: string; className?: string; fallback?: ReactNode }) {
  const [failed, fail] = useState<string>();
  return url && failed !== url ? <img className={className} alt={alt} src={url} referrerPolicy="no-referrer" decoding="async"
    onError={() => fail(url)} /> : <>{fallback}</>;
}

export function Summary({ item, locale, hourCycle = 'auto', heading, settings, source, context }: {
  item: Item; locale: string; hourCycle?: 'auto' | 'h23' | 'h12'; heading: RefObject<HTMLHeadingElement | null>; source: Source; settings?: SourceDisplaySettings; context?: string;
}) {
  const prefs = useVideoPreferences(source, false), t = useMessages();
  const [now, refresh] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => refresh(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const movie = 'versions' in item ? item : undefined;
  const duration = movie && movie.duration > 0 ? formatPlaybackTime(movie.duration) : undefined;
  const remaining = movie && movie.position > 0 && movie.duration > movie.position
    ? t('library:remaining', { time: formatPlaybackTime(Math.floor(movie.duration) - Math.floor(movie.position)) }) : undefined;
  const ends = movie && prefs.showFinish.value === 'true' ? finishTime(movie.duration, movie.position, locale, now, hourCycle) : undefined;
  const info = [item.year, 'seasons' in item && item.seasons.length ? t('library:seasonCount') + ' ' + item.seasons.length : undefined,
    'episodeCount' in item && item.episodeCount ? t('library:episodeCount') + ' ' + item.episodeCount : undefined, duration,
    item.contentRating, item.communityRating ? '★ ' + formatMeasurement(item.communityRating, locale, 1) : undefined, ...(item.genres ?? []).slice(0, 3),
    remaining, ends && t('library:endsAt', { time: ends })].filter(Boolean).join(' · ');
  return <header className="detail-summary">
    <Artwork url={item.backdropUrl ?? item.thumbUrl} className="detail-backdrop" />
    {prefs.poster.value === 'true' && <Artwork url={item.posterUrl} className="detail-poster" />}
    <div className="detail-title">
      {context && <p className="library-context" dir="auto">{context}</p>}
      <h1 ref={heading} tabIndex={-1} dir="auto">
        <Artwork url={settings?.logoAsTitle ? item.logoUrl : undefined} alt={item.title} fallback={item.title} />
      </h1>
      {info && <p dir="auto">{info}</p>}
      {movie && <div className="technical-badges">{mediaBadges(editionFor(movie)).map(badge => <span key={badge} className="mm-spec-tag">{badge}</span>)}</div>}
    </div>
  </header>;
}

export function Synopsis({ text }: { text: string }) {
  const t = useMessages(), paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, expand] = useState(false), [long, overflow] = useState(false);
  useLayoutEffect(() => {
    const node = paragraph.current;
    if (!node || expanded) return;
    const observer = new ResizeObserver(() => overflow(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);
  return text ? <div className="detail-synopsis"><p ref={paragraph} className={expanded ? '' : 'clamped'} dir="auto">{text}</p>
    {long && <button aria-expanded={expanded} onClick={event => {
      const button = event.currentTarget;
      expand(!expanded);
      if (expanded) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
    }}>{t(expanded ? 'library:lessText' : 'library:moreText')}</button>}
  </div> : null;
}

export function Episode({ entry, code, busy, spoilerBlur = false, open, reveal }: {
  entry: LibraryEpisode; code: string; busy: boolean; spoilerBlur?: boolean; open(trigger: HTMLButtonElement): void; reveal(): Promise<LibraryMovie>;
}) {
  const t = useMessages(), [visible, show] = useState<LibraryMovie>();
  const [unblurred, setUnblurred] = useState(false);
  const [error, fail] = useState(false), [pending, load] = useState(false);
  const name = (entry.seasonNumber === 0 ? t('library:special') + ' · ' : '') + (code ? code + ' · ' : '') + entry.title;
  const time = entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : '';
  const row = visible ?? entry;
  const shouldBlurSynopsis = spoilerBlur && !unblurred && !entry.played && !entry.spoilerHidden && Boolean(row.overview);
  return <li className="detail-episode">
    <button className="episode-link" disabled={busy || entry.missing} aria-label={[name, time].filter(Boolean).join(' ')}
      onClick={event => open(event.currentTarget)}>
      <span className="episode-image"><Artwork url={row.thumbUrl ?? row.posterUrl} fallback={<Icon name="film" />} />
        {entry.duration > 0 && entry.position > 0 && <span className="card-progress"
          style={{ width: Math.min(100, 100 * entry.position / entry.duration) + '%' }} />}</span>
      <span className="episode-body"><strong dir="auto">{name}</strong> {entry.played && <Icon name="check" size={16} />}
        <small>{entry.missing ? t('library:missing') : time}</small>
        {row.overview && <span
          className="clamped episode-synopsis"
          data-spoiler-blurred={shouldBlurSynopsis ? 'true' : undefined}
          title={shouldBlurSynopsis ? t('home:clickToReveal') : undefined}
          onClick={shouldBlurSynopsis ? event => {
            event.preventDefault();
            event.stopPropagation();
            setUnblurred(true);
          } : undefined}
          dir="auto"
        >{row.overview}</span>}</span>
    </button>
    {entry.spoilerHidden && <button className="secondary" disabled={busy || pending} onClick={() => {
      if (visible) { show(undefined); return; }
      load(true); fail(false);
      void reveal().then(show, () => fail(true)).finally(() => load(false));
    }}>{t(visible ? 'library:hideSpoiler' : 'library:showSpoiler')}</button>}
    {error && <p role="alert">{t('library:requestError')}</p>}
  </li>;
}

export function Preplay({ movie, sourceLabel, selection, children }: {
  movie: LibraryMovie; sourceLabel?: string; selection: Preselection; children: ReactNode;
}) {
  const t = useMessages(), [expanded, setExpanded] = useState(false), version = editionFor(movie);
  const label = (kind: 'audio' | 'subtitle', index?: number) => {
    if (index === -1) return t('common:off');
    const tracks = version?.tracks?.filter(track => track.kind === kind);
    if (!tracks?.length) return;
    const track = index == null ? tracks.find(track => track.default) : tracks.find(track => track.index === index);
    return track ? displayTrack(track) : t('common:automatic');
  };
  const heading = t('library:preplay');
  const tracks = [label('audio', selection.audio), label('subtitle', selection.subtitle)];
  const names = [sourceLabel, version?.name, ...tracks].filter(Boolean).join(' · ');
  const selected = [selection.audio != null && tracks[0], selection.subtitle != null && tracks[1]];
  return <div className="detail-options">
    <button className="preplay-summary secondary" type="button" aria-expanded={expanded} aria-label={heading} title={names || heading}
      onClick={() => setExpanded(!expanded)}>
      <bdi>{[heading, ...selected].filter(Boolean).join(' · ')}</bdi><Icon name="down" />
    </button>
    {children}
  </div>;
}

export function TrackPicker({ movie, value, change, disabled }: {
  movie: LibraryMovie; value: Preselection; change(selection: Preselection): void; disabled: boolean;
}) {
  const edition = editionFor(movie), t = useMessages();
  const audio = edition?.tracks?.filter(track => track.kind === 'audio') ?? [];
  const subtitles = edition?.tracks?.filter(track => track.kind === 'subtitle') ?? [];
  if (!audio.length && !subtitles.length) return <small>{t('library:trackAtPlayback')}</small>;
  return <>
    {audio.length === 1 ? <span className="edition-label">{displayTrack(audio[0]!)}</span> : audio.length > 1 &&
      <ChoiceMenu<number> label={t('library:audioChoices')} value={value.audio ?? -2} disabled={disabled}
        choices={[{ value: -2, label: t('common:automatic') }, ...audio.map(track => ({ value: track.index, label: displayTrack(track) }))]}
        onChange={audio => change({ audio: audio === -2 ? undefined : audio })} />}
    {subtitles.length > 0 && <ChoiceMenu<number> label={t('library:subtitleChoices')} value={value.subtitle ?? -2} disabled={disabled}
      choices={[{ value: -2, label: t('common:automatic') }, { value: -1, label: t('common:off') },
        ...subtitles.map(track => ({ value: track.index, label: displayTrack(track) }))]}
      onChange={subtitle => change({ subtitle: subtitle === -2 ? undefined : subtitle })} />}
  </>;
}

function MoreVideos({ source, slotId, id, kind, open, title, optional }: {
  source: Source; slotId: string; id: string; kind: SourceVideoExtra; open: Open; title: string; optional?: boolean;
}) {
  const t = useMessages(), page = useExtra(source.video, slotId, id, kind);
  if (!page.entries.length && (optional || !page.failed && !page.busy)) return null;
  return <section className="extra-row">
    <h2>{title}</h2>
    <div>{page.entries.map((entry, i) => <button key={entry.id + i} disabled={entry.missing} onClick={event => open(entry, event.currentTarget)}>
      <Artwork url={entry.thumbUrl ?? entry.posterUrl} fallback={<Icon name={entry.kind === 'track' ? 'music' : 'film'} />} />
      <bdi>{entry.title}</bdi>
    </button>)}</div>
    {page.busy && <p role="status">{t('library:loading')}</p>}
    {page.more && <button className="secondary" onClick={page.load}>{t(page.failed ? 'common:retry' : 'home:more')}</button>}
  </section>;
}

export function Related({ source, item, open, enabled }: { source: Source; item: Item; open: Open; enabled: boolean }) {
  const [person, select] = useState<{ id: string; name: string }>();
  const slotId = item.slotId, t = useMessages();
  if (!slotId) return null;
  const props = { source, slotId, id: item.id, open };
  const edition = 'versions' in item ? editionFor(item) : undefined;
  return <>
    {edition && (edition.partCount ?? 0) > 1 && <MoreVideos {...props} id={edition.id} kind="parts" title={t('library:parts')} />}
    {!!item.trailerCount && <MoreVideos {...props} kind="trailers" title={t('library:trailers')} />}
    {!item.trailerCount && item.remoteTrailers?.map((entry, index) => <a className="secondary" key={index}
      target="_blank" rel="noopener noreferrer" href={entry.url}><Icon name="external" />{entry.title ?? t('library:externalTrailer')}</a>)}
    {!!item.featureCount && <MoreVideos {...props} kind="features" title={t('library:extras')} />}
    {enabled && <MoreVideos {...props} kind="themes" optional title={t('library:themes')} />}
    {!!item.people?.length && <section className="extra-row cast"><h2>{t('library:people')}</h2><div>
      {item.people.map((entry, index) => <button onClick={() => select(entry)} key={index}>
        <Artwork url={entry.imageUrl} fallback={<Icon name="user" />} />
        <bdi>{entry.name}</bdi>{entry.role && <small dir="auto">{entry.role}</small>}
      </button>)}
    </div></section>}
    {person && <Modal title={person.name} onCancel={() => select(undefined)}>
      <MoreVideos {...props} id={person.id} kind="filmography" title={t('library:filmography')} open={(entry, button) => {
        select(undefined); open(entry, button);
      }} />
      <button className="secondary" onClick={() => select(undefined)}>{t('common:close')}</button>
    </Modal>}
    {enabled && <MoreVideos {...props} kind="similar" optional title={t('library:similar')} />}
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
    <p>{info}</p>
    {edition.tracks?.map(track => <p key={track.kind + track.index}>
      {t(track.kind === 'audio' ? 'library:techAudio' : 'library:techSubtitle')} · <bdi>{displayTrack(track)}</bdi>
    </p>)}
  </div>;
  return preference.value === 'true' ? <section className="extra-row"><h2>{t('library:mediaInfo')}</h2>{content}</section>
    : <><button className="secondary" onClick={() => show(true)}>{t('library:mediaInfo')}</button>
      {dialog && <Modal title={t('library:mediaInfo')} onCancel={() => show(false)}>
        {content}<button className="secondary" onClick={() => show(false)}>{t('common:close')}</button>
      </Modal>}</>;
}

type Sequence = { playing: LibraryMovie; steps: VideoStep[]; index: number; serial: number };
export function EditionPlayer({ movie, settings, source, release, disabled, playback, autoplay, selection, stopped, active, versionRecovery }: {
  movie: LibraryMovie; source: Source; settings?: SourceDisplaySettings; selection: Preselection;
  versionRecovery?: ReactNode;
  release: RefObject<(() => Promise<boolean>) | null>; disabled: boolean; playback?: LibraryPlaybackBackend;
  autoplay: boolean; stopped(completed: boolean): void; active(playing: boolean): void;
}) {
  const cinema = useVideoPreferences(source, false).cinema;
  const [sequence, play] = useState<Sequence>(), [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ stage: string; retry(): void; position: number }>();
  const t = useMessages(), request = useRef(0), once = useRef(false);
  const position = resumeAt(movie, settings);
  const pending = useRef<(() => Promise<boolean>) | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    const stop = async () => {
      ++request.current;
      const result = pending.current ? await pending.current() : false;
      setBusy(false); play(undefined); setProblem(undefined); active(false);
      return result;
    };
    release.current = stop;
    return () => { ++request.current; if (release.current === stop) release.current = null; active(false); };
  }, [release, active]);

  async function begin(at: number, mode: 'all' | 'main' | 'skip' = 'all', next?: { steps: VideoStep[]; index: number }) {
    const serial = ++request.current;
    setBusy(true); setProblem(undefined);
    try {
      const steps = next?.steps ?? await videoPlan(source.video, movie, at, cinema.value === 'true' && mode === 'all', mode === 'main');
      if (serial !== request.current) return;
      const index = next?.index ?? 0;
      const playing = await resolveVideoStep(source.video, movie, steps[index]!);
      if (serial !== request.current) return;
      active(true);
      play({ playing, steps, index, serial: ++generation.current });
    } catch (reason) {
      if (serial === request.current) {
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

  if (movie.missing) return <p>{t('library:missing')}</p>;
  if (sequence) {
    const { playing, steps, index, serial } = sequence;
    const main = steps[index]?.role === 'main';
    return <div className="detail-playing">
      {!main && <h2 dir="auto">{playing.title}</h2>}
      <LibraryMoviePlayer key={serial} movie={playing} autoplay source={source} release={pending} disabled={disabled}
        playback={playback} selection={main ? selection : undefined} versionRecovery={main ? versionRecovery : undefined} onStopped={complete => {
          play(undefined); active(false);
          if (complete && index < steps.length - 1) void begin(position, 'all', { steps, index: index + 1 });
          else stopped(complete);
        }} />
    </div>;
  }
  return <>
    <div className="detail-start">
      <button className="start primary" type="button" disabled={busy || disabled || !cinema.loaded} onClick={() => void begin(position)}
        aria-label={t(movie.position > 0 ? 'library:resume' : 'player:start')}
        aria-description={movie.position > 0 ? t('library:resumeDevice', { time: formatPlaybackTime(movie.position) }) : undefined}>
        <Icon name="play" /><span>{movie.position > 0
          ? t('library:resumeDevice', { time: formatPlaybackTime(movie.position) }) : t('player:start')}</span>
      </button>
      {movie.position > 0 && <button className="secondary" disabled={busy || disabled || !cinema.loaded} onClick={() => void begin(0)}>
        {t('library:startOver')}</button>}
      {busy && <p role="status">{t('library:loading')}</p>}
    </div>
    {problem && <Modal alert title={t(problem.stage === 'parts' ? 'library:partsUnavailable' :
      problem.stage === 'intros' ? 'library:introsUnavailable' : 'library:requestError')} onCancel={() => setProblem(undefined)}>
      <button className="primary" onClick={problem.retry}>{t('common:retry')}</button>
      {problem.stage === 'parts' && <button className="secondary" onClick={() => void begin(problem.position, 'main')}>{t('library:playHere')}</button>}
      {problem.stage === 'intros' && <button className="secondary" onClick={() => void begin(problem.position, 'skip')}>{t('library:noIntro')}</button>}
      <button className="secondary" onClick={() => setProblem(undefined)}>{t('common:cancel')}</button>
    </Modal>}
    {!movie.spoilerHidden && movie.chapters.length > 0 && <section className="extra-row chapter-row">
      <h2>{t('library:showChapters')}</h2>
      <div>{movie.chapters.map((chapter, i) => <button key={i} disabled={busy || disabled}
        aria-label={t('library:jumpTo', { time: formatPlaybackTime(chapter.start) })} onClick={() => void begin(chapter.start, 'skip')}>
        <span dir="auto">{chapter.title || String(i + 1)}</span><time>{formatPlaybackTime(chapter.start)}</time></button>)}</div>
    </section>}
  </>;
}
