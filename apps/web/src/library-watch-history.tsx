import { useWatchHistory } from '@mediamanager/app-state/video';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { LibraryMovie, openLibrarySource } from './library-source';

export function LibraryWatchHistory({ movie, source, target }: {
  movie: LibraryMovie; source: ReturnType<typeof openLibrarySource>; target: string;
}) {
  const t = useMessages();
  const { page, loading, failed, expanded, toggle, load } = useWatchHistory(offset => source.call('listWatchStates', movie, offset, target));
  return <section aria-label={t('library:history')}>
    <button className="secondary" type="button" aria-expanded={expanded} onClick={toggle}>{t('library:history')}</button>
    {expanded && <>
      {page && (page.entries.length ? <ul>{page.entries.map((entry, index) => <li key={index}>
        <strong dir="auto">{entry.sourceLabel || t('library:historyOriginUnavailable')}</strong>
        <span> · <bdi>{entry.editionLabel || t('library:historyEditionUnavailable')}</bdi></span>
        {entry.playback && <span> · {entry.playback.played ? t('library:watched') : formatPlaybackTime(entry.playback.positionSeconds)}</span>}
        {entry.favorite?.value && <span> · {t('library:favorite')}</span>}
      </li>)}</ul> : <p>{t('library:noHistory')}</p>)}
      {failed && <p role="alert">{t('library:historyError')}</p>}
      {loading && <p role="status">{t('library:loading')}</p>}
      {(failed || page?.next != null) && <button className="secondary" type="button" disabled={loading}
        onClick={() => void load()}>{t(failed ? 'common:retry' : 'library:historyMore')}</button>}
    </>}
  </section>;
}
