import type { VideoClient } from '@mediamanager/app-state/video';
import type { DownloadRequest } from '@mediamanager/app-state/offline-editions';
import type { HomeClient } from '@mediamanager/app-state/home';
import type { PlaybackController } from '@mediamanager/app-state/device-playback';
import type { PlaybackPluginInfo, PlaybackPluginPreference } from '@mediamanager/app-state/playback-plugins';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { openPlaybackReceiver } from '@mediamanager/app-state/playback-receiver';
import { detectServer } from '@mediamanager/app-state/server-probe';
import type { ProviderRequest } from './provider-channel';
import { providerWorkers } from './provider-window';
import { attachLibraryHost, type LibraryHost } from './library-host-port';
import { trackLibraryClose } from './native-window-close';
import { requestSignalAt } from './library-read';
import { openLibraryRealtime, receiverTransport } from './library-realtime';
import type { LibraryRealtimeNotice } from './library-realtime-sockets';
import type { createDanmakuRuntime } from './danmaku-runtime';
import type { ShaderBackend, ShaderPlan, ShaderProvider, ShaderTier } from '@mediamanager/host-core/video-shaders';
import type { SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import type { DownloadEntry, DownloadKey, OpenedDownload } from './offline-media';
import { forwardOfflinePlayerRequest, type OfflinePlayerRequest } from './offline-player-assets';
export { newLibraryId as createDeviceId } from '@mediamanager/app-state/library';
import type {
  ConnectSlotRequest, createLibraryHub, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo, LibraryWatchStates, WatchSyncDestination,
} from '@mediamanager/app-state/library';

type Hub = ReturnType<typeof createLibraryHub>;
type Commands = Omit<Hub, 'close' | 'readOffline' | 'withPlaybackTurn' | 'openDownload' | 'downloadSource' | 'subscribeCatalogRevoked'> & {
  listPlaybackPlugins(): Promise<PlaybackPluginInfo[]>;
  selectSingleDanmaku(): Promise<void>;
  setPlaybackPlugin(id: string, preference: PlaybackPluginPreference): Promise<PlaybackPluginInfo[]>;
  downloadsAvailable(): boolean;
  listDownloads(slotId: string): Promise<DownloadEntry[]>;
  verifyDownloads(slotId: string): Promise<void>;
  startDownload(item: DownloadRequest): Promise<void>;
  resumeDownload(key: DownloadKey, expected: string): Promise<void>;
  pauseDownload(key: DownloadKey, expected: string): Promise<void>;
  removeDownload(key: DownloadKey, expected: string): Promise<void>;
  openDownloadedFile(key: DownloadKey, expected?: string): Promise<{ item: OpenedDownload; file?: File }>;
  saveOfflinePosition(key: OpenedDownload, position: number, duration: number, ended: boolean, forward: boolean): Promise<void>;
};

export type {
  ConnectionSlot, ConnectSlotRequest, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo, LibraryWatchStates, WatchSyncDestination,
};

type FilterCatalog = import('@mediamanager/host-core/playback-filters').FilterCatalog;
type WorkerCommands = Commands & ReturnType<typeof createDanmakuRuntime> & {
  resumeDanmaku: ReturnType<typeof createDanmakuRuntime>['activateDanmaku'];
  playbackFilterProviders(): FilterCatalog['providers'];
  playbackFilterPlans: FilterCatalog['plans'];
  detectPlaybackCrop: FilterCatalog['detect'];
  shaderProviders(backend: ShaderBackend): ShaderProvider[];
  workspaceShaderProviders(select?: string): Promise<(ShaderProvider & { enabled: boolean })[]>;
  workspaceShaderPasses(provider: string, tier: ShaderTier, values: SourcePluginFieldValues, scope: string): Promise<ShaderPlan[]>;
  shaderPasses(backend: ShaderBackend, provider: string, tier: ShaderTier, values?: SourcePluginFieldValues, instanceSlotId?: string): Promise<ShaderPlan[]>;
};
export type LibraryRequest = {
  [K in keyof WorkerCommands]: { id: number; method: K; args: Parameters<WorkerCommands[K]> }
}[keyof WorkerCommands];

export function openPluginWorker(host?: LibraryHost, onClosed?: () => void, catalogRevoked?: (slotId: string) => void) {
  const worker = new Worker(new URL('./library-worker.ts', import.meta.url), { type: 'module' });
  const providers = providerWorkers();
  let closeHost: (() => void) | undefined;
  if (host) {
    const channel = new MessageChannel();
    closeHost = attachLibraryHost(channel.port1, host);
    worker.postMessage({ hostPort: channel.port2 }, [channel.port2]);
  }
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void; stop?: string }>();
  const books = new Map<string, AbortController>();
  const streams = new Map<string, AbortController>();
  let serial = 0, closed = false;
  function terminate() {
    if (closed) return;
    closed = true;
    providers.close();
    closeHost?.();
    for (const caller of pending.values()) caller.reject(new Error('request'));
    pending.clear();
    for (const controller of books.values()) controller.abort();
    books.clear();
    for (const controller of streams.values()) controller.abort();
    streams.clear();
    worker.terminate();
    onClosed?.();
  }
  worker.onerror = worker.onmessageerror = terminate;
  worker.onmessage = ({ data }: MessageEvent<{ id: number; error?: string; value?: unknown; readingId?: string;
      streamId?: string; renewed?: boolean }
    | { readingRevoked: string } | { streamRevoked: string } | { catalogRevoked: string } | OfflinePlayerRequest | ProviderRequest>) => {
    if ('catalogRevoked' in data) { catalogRevoked?.(data.catalogRevoked); return; }
    if ('providerPort' in data) { providers.start(data); return; }
    if ('offlinePlayerPort' in data) { void forwardOfflinePlayerRequest(data); return; }
    if ('streamRevoked' in data) {
      streams.get(data.streamRevoked)?.abort();
      streams.delete(data.streamRevoked);
      return;
    }
    if ('readingRevoked' in data) {
      books.get(data.readingRevoked)?.abort();
      books.delete(data.readingRevoked);
      return;
    }
    const caller = pending.get(data.id);
    if (!caller) return;
    pending.delete(data.id);
    if (caller.stop) streams.delete(caller.stop);
    if (data.error) caller.reject(new Error(data.error));
    else if (data.streamId) {
      const controller = data.renewed ? streams.get(data.streamId) : new AbortController();
      if (!controller) return caller.reject(new Error('forbidden'));
      streams.set(data.streamId, controller);
      caller.resolve({ ...data.value as LibraryStream, accessSignal: controller.signal });
    }
    else if (data.readingId) {
      const controller = new AbortController();
      books.set(data.readingId, controller);
      caller.resolve({ ...data.value as Omit<LibraryBook, 'signal'>, signal: controller.signal });
    }
    else caller.resolve(data.value);
  };
  function call<K extends keyof WorkerCommands>(method: K, ...args: Parameters<WorkerCommands[K]>) {
    return new Promise<Awaited<ReturnType<WorkerCommands[K]>>>((resolve, reject) => {
      if (closed) { reject(new Error('request')); return; }
      const signalAt = requestSignalAt[method];
      const signal = signalAt === undefined ? undefined : args[signalAt] as AbortSignal | undefined;
      signal?.throwIfAborted();
      const id = ++serial;
      const stop = method === 'update' && args[1] === 'stop' && typeof args[0] === 'string' ? args[0] : undefined;
      function cancel() {
        if (!pending.has(id)) return;
        worker.postMessage({ cancelRead: id });
        // A stream may already be crossing the worker boundary. Deliver it
        // to the retiring player so it can issue its one matching stop.
        if (method === 'prepareLiveChannel') return;
        pending.delete(id);
        reject(signal?.reason);
      }
      signal?.addEventListener('abort', cancel, { once: true });
      const detach = () => signal?.removeEventListener('abort', cancel);
      pending.set(id, {
        resolve: value => { detach(); resolve(value as Awaited<ReturnType<WorkerCommands[K]>>); },
        reject: reason => { detach(); reject(reason); }, stop,
      });
      try { worker.postMessage({ id, method, args: signal ? args.slice(0, signalAt) : args }); }
      catch (error) { pending.delete(id); detach(); reject(error); }
    });
  }
  return { call, close: terminate };
}

export function openLibrarySource(host?: LibraryHost) {
  let onRealtime: ((notice: LibraryRealtimeNotice) => void) | undefined;
  let realtimeRevision = 0, closed = false, closing = false;
  const rooms = new Set<SyncPlayRoom>();
  const receivers = new Set<() => Promise<void>>();
  const livePages = new Set<{ slotId: string; topic: string; update(): void }>();
  const catalogListeners = new Set<(slotId: string) => void>();
  const retiring = new Set<Promise<void>>();
  const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mediamanager.library.slots') : undefined;
  const realtime = openLibraryRealtime(notice => {
    if (notice.type === 'playback-settings') {
      if (!closed && !closing) void worker.call('refreshPlaybackSettings', notice.slotId).catch(() => {});
      return;
    }
    if (notice.type === 'admin-update' || notice.type === 'connected') {
      const topic = notice.type === 'admin-update' ? notice.topic : undefined;
      for (const page of livePages) if (page.slotId === notice.slotId && (!topic || page.topic === topic)) page.update();
      if (notice.type === 'admin-update') return;
    }
    for (const room of rooms) room.notice(notice);
    if (notice.type === 'group-frame') return;
    if (notice.type === 'connected') retryWatchQueue();
    onRealtime?.(notice);
  }, !!host);
  const deviceSource: Parameters<typeof openPlaybackReceiver>[0] = {
    realtimeSlots: realtime.connections,
    setPlaybackReceiver: (...args) => call('setPlaybackReceiver', ...args),
    decodeDeviceCommand: (...args) => call('decodeDeviceCommand', ...args),
    receiverPreview: (...args) => call('receiverPreview', ...args),
  };
  const worker = openPluginWorker(host, () => {
    closed = true;
    for (const room of rooms) void room.disconnect();
    realtime.close();
    changes?.close();
    catalogListeners.clear();
    window.removeEventListener('online', retryWatchQueue);
  }, slotId => { for (const listener of catalogListeners) listener(slotId); });
  async function call<K extends keyof Commands>(method: K, ...args: Parameters<Commands[K]>): Promise<Awaited<ReturnType<Commands[K]>>> {
    const value = await worker.call(method, ...args);
    if (!closing && !closed) {
      const slotsChanged = method === 'connectSlot' || method === 'openDiscoveryCatalog' || (method === 'pollDeviceSignIn' && Boolean(value))
        || method === 'removeSlot' || method === 'signOut' || method === 'setPluginEnabled' || method === 'setProfileLock';
      if (slotsChanged || method === 'moveSlot' || method === 'setServerAlias' || method === 'setWatchSyncDestination') changes?.postMessage('changed');
      if (slotsChanged || (method === 'refreshAccess' && value) || method === 'restorePersistedState' || method === 'unlockProfile'
        || method === 'lockProfiles' || method === 'selectSlot') updateRealtime();
    }
    return value;
  }
  function retryWatchQueue() {
    if (!closed && !closing) void call('flushWatchQueue').catch(() => undefined);
  }
  window.addEventListener('online', retryWatchQueue);
  function updateRealtime() {
    const revision = ++realtimeRevision;
    void call('realtimeSlots').then(slots => {
      if (closing || closed || revision !== realtimeRevision) return;
      for (const room of rooms) {
        const current = slots.find(slot => slot.slotId === room.slotId);
        if (current && !current.syncMessageTypes?.length) void room.disconnect(true);
      }
      realtime.replace(slots.map(slot => ({ ...slot, adminTopics: Array.from(livePages)
        .filter(page => page.slotId === slot.slotId).map(page => page.topic) })));
    }).catch(() => undefined);
  }
  updateRealtime();
  return {
    call,
    async detectSource(address: string, plugins: readonly RegisteredSourcePluginInfo[], signal: AbortSignal, pluginId?: string) {
      if (closed || closing || signal.aborted) return;
      // Public discovery in the browser has no dependency on a storage worker,
      // account mutations or plugin code. Keep the desktop/mobile host transport.
      const match = host ? await call('detectSource', address, pluginId)
        : await detectServer(address, plugins.filter(plugin => plugin.enabled && (pluginId === undefined || plugin.id === pluginId)), undefined, signal);
      if (!closed && !closing && !signal.aborted) return match;
    },
    files: {
      browseFiles: (...args) => call('browseFiles', ...args),
      openFileVideo: (...args) => call('openFileVideo', ...args),
      closeFiles: (...args) => call('closeFiles', ...args),
    } satisfies Pick<Hub, 'browseFiles' | 'openFileVideo' | 'closeFiles'>,
    devices: {
      playbackDevices: (...args) => call('playbackDevices', ...args),
      readDeviceQueue: (...args) => call('readDeviceQueue', ...args),
      editDeviceQueue: (...args) => call('editDeviceQueue', ...args),
      playOnDevice: (...args) => call('playOnDevice', ...args),
      previewOnDevice: (...args) => call('previewOnDevice', ...args),
      enqueueOnDevice: (...args) => call('enqueueOnDevice', ...args),
      controlDevice: (...args) => call('controlDevice', ...args),
    } satisfies PlaybackController,
    playlists: {
      photo: (...args) => call('photo', ...args),
      playlistDirectory: (...args) => call('playlistDirectory', ...args),
      mediaList: (...args) => call('mediaList', ...args),
      instantMix: (...args) => call('instantMix', ...args),
      editPlaylist: (...args) => call('editPlaylist', ...args),
      reviewPlaylistAddition: (...args) => call('reviewPlaylistAddition', ...args),
      playlistSettings: (...args) => call('playlistSettings', ...args),
      savePlaylistSettings: (...args) => call('savePlaylistSettings', ...args),
      reviewListDeletion: (...args) => call('reviewListDeletion', ...args),
      deleteMediaList: (...args) => call('deleteMediaList', ...args),
      collectionDirectory: (...args) => call('collectionDirectory', ...args),
      editCollection: (...args) => call('editCollection', ...args),
    } satisfies Pick<Hub, 'playlistDirectory' | 'mediaList' | 'instantMix' | 'editPlaylist' | 'playlistSettings' | 'savePlaylistSettings'
      | 'reviewPlaylistAddition' | 'reviewListDeletion' | 'deleteMediaList' | 'collectionDirectory' | 'editCollection' | 'photo'>,
    episodes: {
      seriesSeasons: (...args) => call('seriesSeasons', ...args),
      seasonEpisodes: (...args) => call('seasonEpisodes', ...args),
      missingEpisodes: (...args) => call('missingEpisodes', ...args),
      details: (...args) => call('details', ...args),
    } satisfies Pick<Hub, 'seriesSeasons' | 'seasonEpisodes' | 'missingEpisodes' | 'details'>,
    video: {
      details: (...args) => call('details', ...args),
      videoExtras: (...args) => call('videoExtras', ...args),
    } satisfies VideoClient,
    home: {
      photo: (...args) => call('photo', ...args),
      presentation: (...args) => call('presentation', ...args),
      saveLibraryOrders: (...args) => call('saveLibraryOrders', ...args),
      homeStructure: (...args) => call('homeStructure', ...args),
      fetchPage: (...args) => call('fetchPage', ...args),
      libraryPage: (...args) => call('libraryPage', ...args),
      libraryFilters: (...args) => call('libraryFilters', ...args),
      searchCatalog: (...args) => call('searchCatalog', ...args),
      recordSearch: (...args) => call('recordSearch', ...args),
      clearSearchHistory: (...args) => call('clearSearchHistory', ...args),
      homeEditor: (...args) => call('homeEditor', ...args),
      homeCandidates: (...args) => call('homeCandidates', ...args),
      editHome: (...args) => call('editHome', ...args),
      updatePresentation: (...args) => call('updatePresentation', ...args),
      refreshItem: (...args) => call('refreshItem', ...args),
      setPlayed: (...args) => call('setPlayed', ...args),
      setFavorite: (...args) => call('setFavorite', ...args),
      hideFromResume: (...args) => call('hideFromResume', ...args),
    } satisfies HomeClient,
    resolveMediaLink: (...args: Parameters<Hub['resolveMediaLink']>) => call('resolveMediaLink', ...args),
    reportBookProgress: (...args: Parameters<Hub['reportBookProgress']>) => call('reportBookProgress', ...args),
    setReadingDirection: (...args: Parameters<Hub['setReadingDirection']>) => call('setReadingDirection', ...args),
    readPreference: (name: Parameters<Hub['readPreference']>[0]) => call('readPreference', name),
    writePreference: (...args: Parameters<Hub['writePreference']>) => call('writePreference', ...args),
    host,
    searchGroups: () => call('searchGroups'),
    saveSearchGroup: (group: Parameters<Hub['saveSearchGroup']>[0]) => call('saveSearchGroup', group),
    removeSearchGroup: (id: string) => call('removeSearchGroup', id),
    openReceiver(slotId: string, state: Parameters<typeof openPlaybackReceiver>[2],
      deliver: Parameters<typeof openPlaybackReceiver>[3], display?: Parameters<typeof openPlaybackReceiver>[5],
      previews?: Parameters<typeof openPlaybackReceiver>[7]) {
      const receiver = openPlaybackReceiver(deviceSource, slotId, state, deliver, receiverTransport(realtime), display, true, previews);
      let closingReceiver: Promise<void> | undefined;
      function close() {
        return closingReceiver ??= receiver.close().finally(() => { receivers.delete(close); });
      }
      receivers.add(close);
      return { ...receiver, close };
    },
    openGroup(slotId: string) {
      const room = new SyncPlayRoom(slotId, {
        listSyncGroups: id => call('listSyncGroups', id), getSyncGroup: (id, group) => call('getSyncGroup', id, group),
        createSyncGroup: (id, name) => call('createSyncGroup', id, name), joinSyncGroup: (id, group) => call('joinSyncGroup', id, group),
        leaveSyncGroup: id => call('leaveSyncGroup', id), syncClock: id => call('syncClock', id),
        sendSyncAction: (id, action) => call('sendSyncAction', id, action), decodeSyncEvent: (id, frame) => call('decodeSyncEvent', id, frame),
      }, () => realtime.claim(slotId));
      rooms.add(room);
      if (realtime.isConnected(slotId)) room.notice({ type: 'connected', slotId });
      return { room, close() {
        if (!rooms.delete(room)) return;
        const done = room.close();
        retiring.add(done);
        void done.finally(() => retiring.delete(done));
      } };
    },
    // Let the player report its final clock before the library worker shuts down.
    retainPlaybackStop(done: Promise<void>) {
      retiring.add(done);
      const release = () => { retiring.delete(done); };
      void done.then(release, release);
    },
    subscribe(listener: () => void) { if (changes) changes.onmessage = listener; },
    subscribeCatalogRevoked(listener: (slotId: string) => void) {
      catalogListeners.add(listener);
      return () => { catalogListeners.delete(listener); };
    },
    subscribeRealtime(listener: (notice: LibraryRealtimeNotice) => void) { onRealtime = listener; },
    watchAdmin(slotId: string, topic: string, update: () => void) {
      const page = { slotId, topic, update };
      livePages.add(page);
      updateRealtime();
      return () => {
        livePages.delete(page);
        if (!closed && !closing) updateRealtime();
      };
    },
    close() {
      if (closing || closed) return;
      closing = true;
      // Take the snapshot after all synchronous unmount handlers had a
      // chance to register their last decoder and receiver reports.
      trackLibraryClose(Promise.resolve().then(async () => {
        await Promise.allSettled([...Array.from(rooms, room => room.close()), ...Array.from(receivers, stop => stop())]);
        while (retiring.size) await Promise.allSettled([...retiring]);
        realtime.close();
        await call('release');
      }).catch(() => {}).finally(worker.close));
    },
  };
}
