import type { EpisodeContext } from '@mediamanager/app-state/video';
import { useEffect, useState } from 'react';

type Read = () => Promise<EpisodeContext | undefined>;

/** Details, Next and the player use the same episode list, including recovery. */
export function useEpisodePage(read?: Read, initial?: EpisodeContext) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ read: Read; attempt: number; value?: EpisodeContext }>();
  const current = result?.read === read ? result : undefined;
  const value = initial ?? current?.value;
  const pending = !!read && !value && current?.attempt !== attempt;
  useEffect(() => {
    if (!read || initial) return;
    let active = true;
    const finish = (value?: EpisodeContext) => { if (active) setResult({ read, attempt, value }); };
    void read().then(finish, () => finish());
    return () => { active = false; };
  }, [read, initial, attempt]);
  return {
    enabled: !!read, value, pending, failed: !!current && !value,
    retry() { if (!pending) setAttempt(previous => previous + 1); },
  };
}

export type EpisodePage = ReturnType<typeof useEpisodePage>;
