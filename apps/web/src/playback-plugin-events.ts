import type { PlaybackSlot } from '@mediamanager/app-state/playback-plugins';
import { useEffect, useState } from 'react';

const name = 'mediamanager.playback.plugins';
const listeners = new Set<(slot: PlaybackSlot) => void>();
let channel: BroadcastChannel | undefined;

export function playbackPluginsChanged(slot: PlaybackSlot) {
  for (const listener of listeners) listener(slot);
  channel?.postMessage(slot);
}

// A change invalidates only the affected category. Workers recheck SQLite before loading code.
export function usePlaybackPluginRevision(slot?: PlaybackSlot, related?: PlaybackSlot) {
  const [revision, update] = useState(0);
  useEffect(() => {
    const onChange = (next: PlaybackSlot) => {
      if (!slot || slot === next || related === next) update(current => current + 1);
    };
    if (!channel && typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(name);
      channel.onmessage = event => { for (const listener of listeners) listener(event.data); };
    }
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
      if (!listeners.size) { channel?.close(); channel = undefined; }
    };
  }, [slot, related]);
  return revision;
}
