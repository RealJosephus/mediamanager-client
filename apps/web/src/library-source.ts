import type { ConnectionSlot } from '@mediamanager/host-core';
import { attachLibraryHost, type LibraryHost } from './library-host-port';
import { openLibraryRealtime } from './library-realtime';
import type { LibraryRealtimeNotice } from './library-realtime-sockets';
import type { DownloadEntry, DownloadItem, DownloadKey } from './offline-media';
import { forwardOfflinePlayerRequest, type OfflinePlayerRequest } from './offline-player-assets';
export { newLibraryId as createDeviceId } from '@mediamanager/app-state/library';
import type {
  ConnectSlotRequest, createLibraryHub, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo, LibraryWatchStates, WatchSyncDestination,
} from '@mediamanager/app-state/library';

type Hub = ReturnType<typeof createLibraryHub>;
type Commands = Omit<Hub, 'openDownload'> & {
  downloadsAvailable(): boolean;
  listDownloads(slotId: string): Promise<DownloadEntry[]>;
  startDownload(item: DownloadItem): Promise<void>;
  resumeDownload(key: DownloadKey): Promise<void>;
  pauseDownload(key: DownloadKey): Promise<void>;
  removeDownload(key: DownloadKey): Promise<void>;
  openDownloadedFile(key: DownloadKey): Promise<{ item: DownloadItem; file: File }>;
  saveOfflinePosition(key: DownloadKey, position: number, duration: number, ended: boolean): Promise<void>;
};

export type {
  ConnectionSlot, ConnectSlotRequest, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo, LibraryWatchStates, WatchSyncDestination,
};

export type LibraryRequest = {
  [K in keyof Commands]: { id: number; method: K; args: Parameters<Commands[K]> }
}[keyof Commands];

export function openLibrarySource(host?: LibraryHost) {
  const worker = new Worker(new URL('./library-worker.ts', import.meta.url), { type: 'module' });
  let closeHost: (() => void) | undefined;
  if (host) {
    const channel = new MessageChannel();
    closeHost = attachLibraryHost(channel.port1, host);
    worker.postMessage({ hostPort: channel.port2 }, [channel.port2]);
  }
  const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mediamanager.library.slots') : undefined;
  let onRealtime: ((notice: LibraryRealtimeNotice) => void) | undefined;
  const realtime = openLibraryRealtime(notice => {
    if (notice.type === 'connected') retryWatchQueue();
    onRealtime?.(notice);
  });
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  let serial = 0, realtimeRevision = 0, closed = false, closing = false;
  function terminate() {
    closed = true;
    realtime.close();
    closeHost?.();
    changes?.close();
    window.removeEventListener('online', retryWatchQueue);
    for (const caller of pending.values()) caller.reject(new Error('request'));
    pending.clear();
    worker.terminate();
  }
  worker.onerror = worker.onmessageerror = terminate;
  worker.onmessage = ({ data }: MessageEvent<{ id: number; error?: string; value?: unknown } | OfflinePlayerRequest>) => {
    if ('offlinePlayerPort' in data) { void forwardOfflinePlayerRequest(data); return; }
    const caller = pending.get(data.id);
    if (!caller) return;
    pending.delete(data.id);
    if (data.error) caller.reject(new Error(data.error));
    else caller.resolve(data.value);
  };
  function call<K extends keyof Commands>(method: K, ...args: Parameters<Commands[K]>) {
    return new Promise<Awaited<ReturnType<Commands[K]>>>((resolve, reject) => {
      if (closed) { reject(new Error('request')); return; }
      const id = ++serial;
      pending.set(id, { resolve: value => {
        if (!closing) {
          const slotsChanged = method === 'connectSlot' || (method === 'pollDeviceSignIn' && Boolean(value))
            || method === 'removeSlot' || method === 'signOut'
            || method === 'setPluginEnabled';
          if (slotsChanged || method === 'moveSlot' || method === 'setWatchSyncDestination') changes?.postMessage('changed');
          if (slotsChanged || method === 'restorePersistedState') updateRealtime();
        }
        resolve(value as Awaited<ReturnType<Commands[K]>>);
      }, reject });
      worker.postMessage({ id, method, args });
    });
  }
  function retryWatchQueue() {
    if (!closed && !closing) void call('flushWatchQueue').catch(() => undefined);
  }
  window.addEventListener('online', retryWatchQueue);
  function updateRealtime() {
    const revision = ++realtimeRevision;
    void call('realtimeSlots').then(slots => {
      if (!closing && !closed && revision === realtimeRevision) realtime.replace(slots);
    }).catch(() => undefined);
  }
  updateRealtime();
  return {
    call,
    subscribe(listener: () => void) { if (changes) changes.onmessage = listener; },
    subscribeRealtime(listener: (notice: LibraryRealtimeNotice) => void) { onRealtime = listener; },
    close() {
      if (closing || closed) return;
      closing = true;
      realtime.close();
      void call('release').catch(() => {}).finally(terminate);
    },
  };
}
