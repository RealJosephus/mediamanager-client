import { playbackPluginPolicy } from '@mediamanager/app-state/playback-plugins';

export function playbackRevocations(revoke: (id: string) => void) {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel('mediamanager.playback.revoked');
  channel.onmessage = ({ data }) => { if (typeof data === 'string') revoke(data); };
  return channel;
}

// A workspace can keep its own library worker alive across several player sessions.
// Invalidate live grants directly, even when settings belong to another window. Only
// revocations cross the channel. Enabling still requires a fresh read of the store.
export function workerPlaybackPolicy(entries: Parameters<typeof playbackPluginPolicy>[0],
  storage: Parameters<typeof playbackPluginPolicy>[1]) {
  let channel: BroadcastChannel | undefined;
  const policy = playbackPluginPolicy(entries, storage, id => channel?.postMessage(id));
  channel = playbackRevocations(policy.revoke);
  return { ...policy, close() { policy.close(); channel?.close(); } };
}
