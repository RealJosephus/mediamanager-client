import { playbackPluginPolicy, type PlaybackPluginInfo, type PlaybackPluginPreference,
  type PlaybackSlot } from '@mediamanager/app-state/playback-plugins';

export type TVPlaybackPlugin = PlaybackPluginInfo & { revision: number };
type Observer = (items: TVPlaybackPlugin[]) => void;

/** The settings screen and each player surface can outlive one another.
 * A reset keeps an on-demand package in the menu but retires its old
 * commands and native effects. Selecting it must not remount its own menu. */
export function tvPlaybackPolicy(entries: Parameters<typeof playbackPluginPolicy>[0],
  storage: Parameters<typeof playbackPluginPolicy>[1]) {
  const observers = new Set<Observer>();
  const revisions = new Map<string, number>();
  const policy = playbackPluginPolicy(entries, storage, id => revisions.set(id, (revisions.get(id) ?? 0) + 1));
  const view = (items: PlaybackPluginInfo[]) => items.map(item => ({ ...item, revision: revisions.get(item.id) ?? 0 }));
  function publish(items: PlaybackPluginInfo[]) {
    const snapshot = view(items);
    for (const receive of observers) receive(snapshot);
  }
  return {
    choices: policy.choices, grant: policy.grant, resume: policy.resume,
    subscribe(update: Observer, fail: () => void) {
      let initial = true;
      const receive: Observer = items => { initial = false; update(items); };
      observers.add(receive);
      void policy.list().then(items => { if (initial) receive(view(items)); }, () => { if (initial) fail(); });
      return () => { initial = false; observers.delete(receive); };
    },
    async activate(slot: PlaybackSlot, id: string) {
      const grant = await policy.activate(slot, id);
      const items = await policy.list();
      grant.throwIfAborted();
      publish(items);
      return grant;
    },
    async set(id: string, value: PlaybackPluginPreference) {
      publish(await policy.set(id, value));
    },
  };
}

export function playbackPanelKey(plugins: readonly TVPlaybackPlugin[], slot: PlaybackSlot) {
  return JSON.stringify(plugins.filter(p => p.slot === slot && (p.onDemand || p.enabled)).map(p => [p.id, p.revision]));
}
