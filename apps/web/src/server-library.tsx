import { formatPlaybackTime, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { openLibrarySource, tabDeviceId, type LibraryMovie, type LibraryPage } from './library-source';
import { LibraryMoviePlayer } from './library-movie-player';
import { ChoiceMenu } from './selection-controls';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;

export function ServerLibrary() {
  const t = useMessages();
  const source = useRef<Source | null>(null);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [address, setAddress] = useState(''), [username, setUsername] = useState(''), [password, setPassword] = useState('');
  const [account, setAccount] = useState<string | null>(null);
  const [draft, setDraft] = useState(''), [search, setSearch] = useState('');
  const [resumeOnly, setResumeOnly] = useState(false);
  const [page, setPage] = useState<LibraryPage>(), [movie, setMovie] = useState<LibraryMovie>();
  const [busy, setBusy] = useState(false), [error, setError] = useState<LibraryMessage>();
  const title = useRef<HTMLHeadingElement>(null), selected = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => () => { source.current?.close(); source.current = null; }, []);
  useEffect(() => {
    if (movie) title.current?.focus();
    else if (selected.current) (selected.current.isConnected ? selected.current : listHeading.current)?.focus();
  }, [movie]);

  function reset() {
    setAccount(null); setPage(undefined); setMovie(undefined); setPassword(''); setDraft(''); setSearch(''); setResumeOnly(false);
    selected.current = null;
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
  function browse(query: string, offset = 0, resumeList = resumeOnly) {
    void run(active => active.call('browse', query, offset, resumeList), result => {
      if (!resumeList) setSearch(query);
      setResumeOnly(resumeList);
      setPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }
  useEffect(() => { if (account !== null) browse(''); }, [account]);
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
      <div hidden={!!movie}>
        <div className="library-heading"><h1 ref={listHeading} tabIndex={-1}>{t(resumeOnly ? 'library:continueWatching' : 'library:movies')}</h1>
          <button className="secondary" disabled={busy} onClick={() => browse(search, 0, !resumeOnly)}>
            {t(resumeOnly ? 'library:allMovies' : 'library:continueWatching')}</button></div>
        {!resumeOnly && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browse(draft.trim()); }}>
          <label>{t('library:searchMovies')}<input type="search" value={draft} onChange={event => setDraft(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>{t('library:search')}</button>
        </form>}
        {page && (page.entries.length ? <ul className="library-movies">{page.entries.map(entry => <li key={entry.id}>
          <button disabled={busy} onClick={event => {
            selected.current = event.currentTarget;
            void run(active => active.call('details', entry.id), setMovie);
          }}><span dir="auto">{entry.title}</span><span>{resumeOnly ? formatPlaybackTime(entry.position) : entry.year}</span></button>
        </li>)}</ul> : <p>{t(resumeOnly ? 'library:noResume' : 'library:empty')}</p>)}
        {page?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browse(search, page.next!)}>{t('library:loadMore')}</button>}
      </div>
      {movie && <article className="library-detail">
        <button className="secondary" disabled={busy} onClick={() => {
          if (!resumeOnly) { setError(undefined); setMovie(undefined); return; }
          void run(async active => {
            await release.current?.();
            return active.call('browse', '', 0, true);
          }, result => { setPage(result); setMovie(undefined); });
        }}>{t('library:back')}</button>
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
