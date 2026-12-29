import { playbackPluginPolicy } from '@mediamanager/app-state/playback-plugins';

// A workspace can keep its own library worker alive across several player sessions.
// Invalidate live grants directly, even when settings belong to another window. Only
// revocations cross the channel. Enabling still requires a fresh read of the store.
export function workerPlaybackPolicy(entries: Parameters<typeof playbackPluginPolicy>[0],
  storage: Parameters<typeof playbackPluginPolicy>[1]) {
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mediamanager.playback.revoked') : undefined;
  const policy = playbackPluginPolicy(entries, storage, id => channel?.postMessage(id));
  if (channel) channel.onmessage = ({ data }) => { if (typeof data === 'string') policy.revoke(data); };
  return { ...policy, close() { policy.close(); channel?.close(); } };
}
