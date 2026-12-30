import type { EpisodeContext } from '@mediamanager/app-state/video';
import { useEffect, useMemo, useState } from 'react';
import type { LibraryMovie } from './library-source';

type Read = (signal: AbortSignal) => Promise<EpisodeContext | undefined>;

/** Details, Next and the player use the same episode list, including recovery. */
export function useEpisodePage(read?: Read, initial?: EpisodeContext, movie?: LibraryMovie) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ read: Read; attempt: number; value?: EpisodeContext }>();
  const current = result?.read === read ? result : undefined;
  const page = initial ?? current?.value;
  // Details refresh after playback or a watch-state change. Keep list artwork and spoiler decisions intact.
  const value = useMemo(() => {
    if (!page || movie?.type !== 'episode') return page;
    const episodes = page.episodes.map(row => row.id !== movie.id ? row : {
      ...row, played: movie.played ?? row.played, favorite: movie.favorite ?? row.favorite,
      position: movie.positionKnown === false ? row.position : movie.position,
    });
    return { ...page, episodes };
  }, [page, movie]);
  const pending = !!read && !value && current?.attempt !== attempt;
  useEffect(() => {
    if (!read || initial) { setResult(undefined); return; }
    const owner = new AbortController();
    const finish = (value?: EpisodeContext) => { if (!owner.signal.aborted) setResult({ read, attempt, value }); };
    void read(owner.signal).then(finish, () => finish());
    return () => owner.abort();
  }, [read, initial, attempt]);
  return {
    enabled: !!read, value, pending, failed: !!current && !value,
    retry() { if (!pending) setAttempt(previous => previous + 1); },
  };
}

export type EpisodePage = ReturnType<typeof useEpisodePage>;
