import { tvPlaybackPolicy, type TVPlaybackPlugin } from './playback-policy';
import { danmaku, masks, playbackFilters, shaders } from '@mediamanager/tv-library-bundle';
import { useEffect, useMemo, useState } from 'react';
import { openLibraryStore } from './library';
import { tvPlaybackPrograms } from './plugin-capabilities';

export const playbackPrograms = tvPlaybackPrograms([...danmaku, ...masks, ...playbackFilters, ...shaders]);
export const playbackPlugins = tvPlaybackPolicy(Object.values(playbackPrograms).flat(), openLibraryStore);

export function usePlaybackPlugins() {
  const [plugins, update] = useState<TVPlaybackPlugin[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => playbackPlugins.subscribe(items => { update(items); fail(false); }, () => fail(true)), []);
  const allowed = useMemo(() => new Set(plugins.filter(p => p.onDemand || p.enabled).map(p => p.id)), [plugins]);
  return { plugins, allowed, failed, change: playbackPlugins.set };
}
