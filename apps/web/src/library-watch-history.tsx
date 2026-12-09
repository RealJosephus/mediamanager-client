import { formatPlaybackTime } from '@mediamanager/i18n';
import { useState } from 'react';
import type { LibraryMovie, LibraryWatchStates, openLibrarySource } from './library-source';

export function LibraryWatchHistory({ movie, source }: { movie: LibraryMovie; source: ReturnType<typeof openLibrarySource> }) {
  const [page, setPage] = useState<LibraryWatchStates>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load(offset = 0) {
    setLoading(true);
    setFailed(false);
    try {
      const result = await source.call('listWatchStates', movie, offset);
      setPage(previous => ({ next: result.next, entries: offset ? [...(previous?.entries ?? []), ...result.entries] : result.entries }));
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }

  return <section aria-label="Cross-source watch history">
    <button className="secondary" type="button" disabled={loading} onClick={() => void load()}>Cross-source watch history</button>
    {failed && <p role="alert">Could not load watch history.</p>}
    {loading && <p role="status">Loading watch history…</p>}
    {page && (page.entries.length ? <ul>{page.entries.map(entry => <li
      key={JSON.stringify([entry.originServerId, entry.originProfileId, entry.originItemId, entry.editionKey])}>
      <strong dir="auto">{entry.sourceLabel}</strong>
      <span dir="auto"> · {entry.editionLabel}</span>
      {entry.playback && <span> · {entry.playback.played ? 'Watched' : formatPlaybackTime(entry.playback.positionSeconds)}</span>}
      {entry.favorite?.value && <span> · Favorite</span>}
    </li>)}</ul> : <p>No cross-source watch history.</p>)}
    {page?.next != null && <button className="secondary" type="button" disabled={loading}
      onClick={() => void load(page.next!)}>Load more watch history</button>}
  </section>;
}
