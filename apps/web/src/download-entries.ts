import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { openLibrarySource } from './library-source';
import { downloadChannel, type DownloadEntry, type DownloadKey } from './offline-media';
import { transferring } from '@mediamanager/app-state/offline-model';

type Source = ReturnType<typeof openLibrarySource>;
type Snapshot = { source: Source; scope: string; entries: DownloadEntry[]; failed: boolean };

export type DownloadTarget = Pick<DownloadKey, 'slotId' | 'itemId'> & { versionId?: string; mediaSourceId?: string };

export function matchesDownload(item: DownloadKey & { mediaSourceId?: string }, target: DownloadTarget) {
  return item.slotId === target.slotId && item.itemId === target.itemId &&
    (target.versionId === undefined || item.versionId === target.versionId) &&
    (target.mediaSourceId === undefined || (item.mediaSourceId ?? item.versionId) === target.mediaSourceId);
}

/** Downloads, detail actions and local search must see the same transitions, including other tabs. */
export function useDownloadEntries(source: Source, slots: readonly string[],
  { active = true, interrupt }: { active?: boolean; interrupt?: () => void } = {}) {
  const scope = JSON.stringify(slots);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [retrying, setRetrying] = useState(false);
  const revision = useRef(0);
  const onInterrupt = useEffectEvent(() => interrupt?.());
  const current = snapshot?.source === source && snapshot.scope === scope ? snapshot : undefined;
  const entries = current?.entries;
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const ids = JSON.parse(scope) as string[];
    const lists = await Promise.allSettled(ids.map(id => source.call('listDownloads', id)));
    if (revision.current !== request) return;
    setSnapshot({ source, scope, entries: lists.flatMap(result => result.status === 'fulfilled' ? result.value : []),
      failed: lists.some(result => result.status === 'rejected') });
    setRetrying(false);
  }, [source, scope]);
  useEffect(() => {
    // Keep the hidden list and its focus target while playback owns the
    // subscription. Refresh it immediately when the user returns.
    if (!active) return;
    const ids = JSON.parse(scope) as string[];
    if (!ids.length) { setSnapshot(undefined); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(downloadChannel) : undefined;
    if (channel) channel.onmessage = ({ data }) => {
      if (!ids.includes(data?.slotId)) return;
      if (data.type === 'interrupt' && !data.owner) onInterrupt();
      if (!timer) timer = setTimeout(() => { timer = undefined; void refresh(); }, 100);
    };
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', visible);
    void refresh();
    return () => {
      ++revision.current;
      clearTimeout(timer);
      channel?.close();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh, scope, active]);
  // Native transfers and a killed browser worker may stop without broadcasting a change.
  useEffect(() => {
    const busy = entries?.some(transferring);
    if (!active || !entries || !busy && !source.host) return;
    const timer = setTimeout(() => { if (!document.hidden) void refresh(); }, source.host && busy ? 700 : 2500);
    return () => clearTimeout(timer);
  }, [source, entries, refresh, active]);
  return { entries, failed: current?.failed, refresh, retrying,
    retry() { setRetrying(true); void refresh(); } };
}
