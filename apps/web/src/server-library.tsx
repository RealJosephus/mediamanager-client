import { formatPlaybackTime, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import {
  openLibrarySource, tabDeviceId,
  type LibraryEpisode, type LibraryMovie, type LibraryNextUpPage, type LibraryPage, type LibrarySeries, type LibrarySeriesPage,
} from './library-source';
import { LibraryMoviePlayer } from './library-movie-player';
import { ChoiceMenu } from './selection-controls';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
type LibrarySection = 'movies' | 'resume' | 'shows' | 'nextUp';

function formatEpisodeTag(t: ReturnType<typeof useMessages>, item: { seasonNumber?: number; episodeNumber?: number; episodeNumberEnd?: number }) {
  const { seasonNumber, episodeNumber, episodeNumberEnd } = item;
  if (seasonNumber !== undefined && episodeNumber !== undefined) {
    if (episodeNumberEnd !== undefined && episodeNumberEnd > episodeNumber) {
      return t('library:episodeRange', { season: seasonNumber, episode: episodeNumber, end: episodeNumberEnd });
    }
    return t('library:episodeCode', { season: seasonNumber, episode: episodeNumber });
  }
  if (episodeNumber !== undefined) return t('library:episodeNumber', { episode: episodeNumber });
  return '';
}

export function ServerLibrary() {
  const t = useMessages();
  const source = useRef<Source | null>(null);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [address, setAddress] = useState(''), [username, setUsername] = useState(''), [password, setPassword] = useState('');
  const [account, setAccount] = useState<string | null>(null);
  const [section, setSection] = useState<LibrarySection>('movies');
  const [draft, setDraft] = useState(''), [search, setSearch] = useState('');
  const [seriesDraft, setSeriesDraft] = useState(''), [seriesSearch, setSeriesSearch] = useState('');
  const [page, setPage] = useState<LibraryPage>();
  const [seriesPage, setSeriesPage] = useState<LibrarySeriesPage>();
  const [nextUpPage, setNextUpPage] = useState<LibraryNextUpPage>();
  const [series, setSeries] = useState<LibrarySeries>();
  const [seasonId, setSeasonId] = useState<string>();
  const [episodes, setEpisodes] = useState<LibraryEpisode[]>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [busy, setBusy] = useState(false), [error, setError] = useState<LibraryMessage>();
  const title = useRef<HTMLHeadingElement>(null), seriesTitle = useRef<HTMLHeadingElement>(null);
  const selected = useRef<HTMLButtonElement | null>(null), selectedSeries = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => { source.current?.close(); source.current = null; }, []);
  useEffect(() => {
    if (movie) title.current?.focus();
    else if (series) {
      if (selected.current?.isConnected) selected.current.focus();
      else seriesTitle.current?.focus();
    } else if (selectedSeries.current) (selectedSeries.current.isConnected ? selectedSeries.current : listHeading.current)?.focus();
    else if (selected.current) (selected.current.isConnected ? selected.current : listHeading.current)?.focus();
  }, [movie, series]);

  function reset() {
    setAccount(null); setSection('movies'); setPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined);
    setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined); setMovie(undefined);
    setPassword(''); setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch('');
    selected.current = null; selectedSeries.current = null;
  }
  async function run<T>(work: (active: Source) => Promise<T>, apply: (result: T) => void) {
    if (busy) return;
    setError(undefined); setBusy(true);
    let active = source.current;
    try {
      active = source.current ??= openLibrarySource();
      const result = await work(active);
      if (source.current === active) apply(result);
    } catch (reason) {
      if (source.current !== active) return;
      const code = reason instanceof Error ? reason.message : '';
      if (code === 'unauthorized' && account !== null) {
        active?.close(); source.current = null;
        reset(); setError('library:expired'); setBusy(false);
      } else {
        setError(code === 'address' ? 'library:addressError' : code === 'unauthorized' ? 'library:loginError'
          : code === 'forbidden' ? 'library:forbidden' : code === 'response' ? 'library:responseError' : 'library:requestError');
      }
    } finally { if (source.current === active) setBusy(false); }
  }
  function signIn() {
    void run(active => active.call('connect', { address: address.trim(), username, password, deviceId: tabDeviceId() }),
      name => { setPassword(''); setAccount(name); });
  }
  function browseMovies(query: string, offset = 0, resumeList = section === 'resume') {
    void run(active => active.call('browse', query, offset, resumeList), result => {
      if (!resumeList) setSearch(query);
      setSection(resumeList ? 'resume' : 'movies');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }
  function browseShows(query: string, offset = 0) {
    void run(active => active.call('browseSeries', query, offset), result => {
      setSeriesSearch(query);
      setSection('shows');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setSeriesPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }
  function browseNextUp(offset = 0) {
    void run(active => active.call('nextUp', offset), result => {
      setSection('nextUp');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setNextUpPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }
  function openSeries(id: string) {
    void run(async active => {
      const show = await active.call('seriesSeasons', id);
      const firstSeason = show.seasons[0]?.id;
      const list = await active.call('seasonEpisodes', id, firstSeason);
      return { show, firstSeason, list };
    }, ({ show, firstSeason, list }) => {
      selected.current = null;
      setSeries(show); setSeasonId(firstSeason); setEpisodes(list);
    });
  }
  function selectSeason(nextSeasonId: string) {
    if (!series || nextSeasonId === seasonId) return;
    void run(active => active.call('seasonEpisodes', series.id, nextSeasonId), list => {
      setSeasonId(nextSeasonId); setEpisodes(list);
    });
  }
  useEffect(() => { if (account !== null) browseMovies('', 0, false); }, [account]);

  const currentEpisodeIndex = movie && episodes ? episodes.findIndex(entry => entry.id === movie.id) : -1;
  const followingEpisode = currentEpisodeIndex >= 0 && episodes ? episodes[currentEpisodeIndex + 1] : undefined;
  const headingKey: LibraryMessage = section === 'resume' ? 'library:continueWatching'
    : section === 'shows' ? 'library:shows' : section === 'nextUp' ? 'library:nextUp' : 'library:movies';
  const backKey: LibraryMessage = section === 'shows' && series ? 'library:backToEpisodes'
    : section === 'nextUp' ? 'library:backToNextUp' : 'library:back';
  const detailEpisodeCode = movie && movie.type === 'episode' ? formatEpisodeTag(t, movie) : '';

  return <section className="server-library" aria-busy={busy}>
    {account === null ? <>
      <h1>{t('library:connect')}</h1>
      <form className="server-login" onSubmit={event => { event.preventDefault(); signIn(); }}>
        <label>{t('library:address')}<input type="url" required autoCapitalize="none" spellCheck={false}
          value={address} onChange={event => setAddress(event.target.value)} /></label>
        <label>{t('library:username')}<input required autoComplete="username" autoCapitalize="none" spellCheck={false}
          value={username} onChange={event => setUsername(event.target.value)} /></label>
        <label>{t('library:password')}<input type="password" autoComplete="current-password"
          value={password} onChange={event => setPassword(event.target.value)} /></label>
        <button className="primary" disabled={busy}>{t('library:signIn')}</button>
      </form>
    </> : <>
      <div className="library-account"><span>{account}</span><button className="secondary" disabled={busy}
        onClick={() => void run(async active => {
          await release.current?.();
          await active.call('signOut');
        }, reset)}>{t('library:signOut')}</button></div>
      <div hidden={!!movie || !!series}>
        <div className="library-heading">
          <h1 ref={listHeading} tabIndex={-1}>{t(headingKey)}</h1>
          <div className="library-nav">
            {section !== 'movies' && <button className="secondary" disabled={busy}
              onClick={() => browseMovies(search, 0, false)}>{t('library:allMovies')}</button>}
            {section !== 'resume' && <button className="secondary" disabled={busy}
              onClick={() => browseMovies(search, 0, true)}>{t('library:continueWatching')}</button>}
            {section !== 'shows' && <button className="secondary" disabled={busy}
              onClick={() => browseShows(seriesSearch, 0)}>{t('library:shows')}</button>}
            {section !== 'nextUp' && <button className="secondary" disabled={busy}
              onClick={() => browseNextUp(0)}>{t('library:nextUp')}</button>}
          </div>
        </div>
        {section === 'movies' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseMovies(draft.trim(), 0, false); }}>
          <label>{t('library:searchMovies')}<input type="search" value={draft} onChange={event => setDraft(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>{t('library:search')}</button>
        </form>}
        {section === 'shows' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseShows(seriesDraft.trim(), 0); }}>
          <label>{t('library:searchShows')}<input type="search" value={seriesDraft} onChange={event => setSeriesDraft(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>{t('library:search')}</button>
        </form>}
        {(section === 'movies' || section === 'resume') && page && (page.entries.length ? <ul className="library-movies">{page.entries.map(entry => <li key={entry.id}>
          <button disabled={busy} onClick={event => {
            selected.current = event.currentTarget;
            void run(active => active.call('details', entry.id), setMovie);
          }}><span dir="auto">{entry.title}</span><span>{section === 'resume' ? formatPlaybackTime(entry.position) : entry.year}</span></button>
        </li>)}</ul> : <p>{t(section === 'resume' ? 'library:noResume' : 'library:empty')}</p>)}
        {(section === 'movies' || section === 'resume') && page?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseMovies(search, page.next!, section === 'resume')}>{t('library:loadMore')}</button>}
        {section === 'shows' && seriesPage && (seriesPage.entries.length ? <ul className="library-movies">{seriesPage.entries.map(entry => <li key={entry.id}>
          <button disabled={busy} onClick={event => {
            selectedSeries.current = event.currentTarget;
            openSeries(entry.id);
          }}><span dir="auto">{entry.title}</span><span>{entry.year}</span></button>
        </li>)}</ul> : <p>{t('library:noShows')}</p>)}
        {section === 'shows' && seriesPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseShows(seriesSearch, seriesPage.next!)}>{t('library:loadMoreShows')}</button>}
        {section === 'nextUp' && nextUpPage && (nextUpPage.entries.length ? <ul className="library-movies">{nextUpPage.entries.map(entry => {
          const code = formatEpisodeTag(t, entry);
          const subtitle = [entry.seriesName, code, entry.title].filter(Boolean).join(' · ');
          return <li key={entry.id}>
            <button disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              void run(active => active.call('details', entry.id), setMovie);
            }}><span dir="auto">{subtitle}</span><span>{entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : ''}</span></button>
          </li>;
        })}</ul> : <p>{t('library:noNextUp')}</p>)}
        {section === 'nextUp' && nextUpPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseNextUp(nextUpPage.next!)}>{t('library:loadMoreNextUp')}</button>}
      </div>
      {series && !movie && <article className="library-detail">
        <button className="secondary" disabled={busy} onClick={() => {
          setError(undefined); setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
        }}>{t('library:backToShows')}</button>
        <h1 ref={seriesTitle} tabIndex={-1} dir="auto">{series.title}</h1>
        {series.year && <p>{series.year}</p>}
        {series.overview && <p dir="auto">{series.overview}</p>}
        {series.seasons.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:season')}</legend>
          <ChoiceMenu<string> label={t('library:season')} hideLabel value={seasonId} disabled={busy}
            choices={series.seasons.map(entry => ({ value: entry.id, label: entry.name }))}
            onChange={selectSeason} />
        </fieldset>}
        {episodes && (episodes.length ? <ul className="library-movies">{episodes.map(entry => {
          const code = formatEpisodeTag(t, entry);
          return <li key={entry.id}>
            <button disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              void run(active => active.call('details', entry.id), setMovie);
            }}><span dir="auto">{code ? code + ' · ' + entry.title : entry.title}</span>
              <span>{entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : ''}</span></button>
          </li>;
        })}</ul> : <p>{t('library:noEpisodes')}</p>)}
      </article>}
      {movie && <article className="library-detail">
        <div className="library-detail-actions">
          <button className="secondary" disabled={busy} onClick={() => {
            if (section === 'resume') {
              void run(async active => {
                await release.current?.();
                return active.call('browse', '', 0, true);
              }, result => { setPage(result); setMovie(undefined); });
              return;
            }
            if (section === 'nextUp') {
              void run(async active => {
                await release.current?.();
                return active.call('nextUp', 0);
              }, result => { setNextUpPage(result); setMovie(undefined); });
              return;
            }
            if (section === 'shows' && series) {
              void run(async active => {
                await release.current?.();
                return active.call('seasonEpisodes', series.id, seasonId);
              }, list => { setEpisodes(list); setMovie(undefined); });
              return;
            }
            setError(undefined); setMovie(undefined);
          }}>{t(backKey)}</button>
          {followingEpisode && <button className="secondary" disabled={busy} onClick={() => {
            void run(async active => {
              await release.current?.();
              return active.call('details', followingEpisode.id);
            }, setMovie);
          }}>{t('library:nextEpisode')}</button>}
        </div>
        {movie.type === 'episode' && (movie.seriesName || detailEpisodeCode) && <p className="library-context" dir="auto">
          {[movie.seriesName, detailEpisodeCode].filter(Boolean).join(' · ')}
        </p>}
        <h1 ref={title} tabIndex={-1} dir="auto">{movie.title}</h1>
        {movie.versions.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:version')}</legend>
          <ChoiceMenu<string> label={t('library:version')} hideLabel value={movie.versionId} disabled={busy}
            choices={movie.versions.map(entry => ({
              value: entry.id,
              label: entry.position > 0 ? t('library:versionResume', { name: entry.name, position: formatPlaybackTime(entry.position) }) : entry.name,
            }))}
            onChange={nextVersionId => {
              if (nextVersionId === movie.versionId) return;
              void run(async active => {
                const stopped = await release.current?.();
                if (stopped) return active.call('details', movie.id, nextVersionId);
                const selectedVersion = movie.versions.find(entry => entry.id === nextVersionId);
                return selectedVersion ? { ...movie, versionId: selectedVersion.id, duration: selectedVersion.duration,
                  position: selectedVersion.position, chapters: selectedVersion.chapters } : movie;
              }, setMovie);
            }} />
        </fieldset>}
        {source.current && <LibraryMoviePlayer key={movie.id + ':' + movie.versionId} movie={movie} source={source.current} release={release} disabled={busy}
          onStopped={() => void run(active => active.call('details', movie.id, movie.versionId), setMovie)} />}
        {movie.year && <p>{movie.year}</p>}
        {movie.overview && <p dir="auto">{movie.overview}</p>}
        <dl>{movie.duration > 0 && <><dt>{t('library:duration')}</dt><dd>{formatPlaybackTime(movie.duration)}</dd></>}
          {movie.position > 0 && <><dt>{t('library:resumePosition')}</dt><dd>{formatPlaybackTime(movie.position)}</dd></>}</dl>
      </article>}
    </>}
    {busy && <p role="status">{t('library:loading')}</p>}
    {error && <p role="alert" className="error">{t(error)}</p>}
  </section>;
}
