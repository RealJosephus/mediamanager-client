import { playbackPluginPolicy, type PlaybackPluginInfo } from '@mediamanager/app-state/playback-plugins';
import { danmaku, masks, playbackFilters, shaders } from '@mediamanager/tv-library-bundle';
import { useEffect, useMemo, useState } from 'react';
import { openLibraryStore } from './library';
import { tvPlaybackPrograms } from './plugin-capabilities';

export const playbackPrograms = tvPlaybackPrograms([...danmaku, ...masks, ...playbackFilters, ...shaders]);
export const playbackPlugins = playbackPluginPolicy(Object.values(playbackPrograms).flat(), openLibraryStore);
const listeners = new Set<(items: PlaybackPluginInfo[]) => void>();

export function usePlaybackPlugins() {
  const [plugins, update] = useState<PlaybackPluginInfo[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let current = true;
    const receive = (next: PlaybackPluginInfo[]) => { current = false; update(next); fail(false); };
    listeners.add(receive);
    void playbackPlugins.list().then(items => { if (current) receive(items); }, () => { if (current) fail(true); });
    return () => { current = false; listeners.delete(receive); };
  }, []);
  const allowed = useMemo(() => new Set(plugins.filter(p => p.onDemand || p.enabled).map(p => p.id)), [plugins]);
  async function change(id: string, enabled: boolean) {
    const next = await playbackPlugins.set(id, enabled);
    for (const listener of listeners) listener(next);
  }
  return { plugins, allowed, failed, change };
}
