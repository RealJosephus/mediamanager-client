import { version } from '../package.json';
import { systemLocale } from '@mediamanager/i18n';
import { detectWebHostCapabilities, discoverPluginEntries, discoverSourcePlugins, hasExtractorPackages, installedPlaybackPackages } from './plugin-loader';
import { workerPlaybackPolicy } from './playback-plugin-policy';
import { librarySourceCapabilities } from '@mediamanager/app-state';
import { createPlaybackFilterCatalog } from '@mediamanager/host-core/playback-filters';
import { createVideoShaderCatalog, type ShaderBackend } from '@mediamanager/host-core/video-shaders';
import { browserQualityNetwork } from '@mediamanager/app-state/quality-preferences';
import { createLibraryHub, type LibraryBook, type LibraryStream } from '@mediamanager/app-state/library';
import { accessibleMediaSlots } from '@mediamanager/host-core';
import type { LibraryRequest } from './library-source';
import { requestSignalAt } from './library-read';
import { playbackPluginStorage } from '@mediamanager/sqlite-engine';
import { openWebMediaStore } from './web-sqlite';
import { libraryServicesFromPort } from './library-host-port';
import type { createDanmakuRuntime } from './danmaku-runtime';
import { nativeDownloads } from './native-downloads';
import type { DownloadItem, DownloadKey, OfflineDownloads } from './offline-media';
import { saveEdition } from '@mediamanager/app-state/offline-editions';
import { pinOfflinePlayer } from './offline-player-assets';

let hubReady: Promise<ReturnType<typeof createLibraryHub>> | undefined;
let hostPort: MessagePort | undefined;
let servicesReady: ReturnType<typeof openServices> | undefined;
let danmakuReady: Promise<ReturnType<typeof createDanmakuRuntime>> | undefined;
let downloads: OfflineDownloads | undefined;
let native: Awaited<ReturnType<typeof nativeDownloads>>;
const playback = workerPlaybackPolicy(installedPlaybackPackages(), async () =>
  (await (servicesReady ??= openServices(false))).store);


async function openServices(withDownloads = true) {
  if (hostPort) {
    const services = libraryServicesFromPort(hostPort);
    if (withDownloads) native = await nativeDownloads(services.transfer);
    return services;
  }
  const { store } = await openWebMediaStore(withDownloads);
  downloads = store.downloads;
  return { store, qualityNetwork: async () => browserQualityNetwork(navigator), fetchSource: undefined, extractors: undefined, extract: undefined };
}

async function initializeDanmaku() {
  const { createDanmakuRuntime } = await import('./danmaku-runtime');
  const services = await (servicesReady ??= openServices(false)).catch(() => undefined);
  return createDanmakuRuntime(services?.store, services?.fetchSource, playback.grant);
}

async function initialize() {
  const { store, qualityNetwork, fetchSource, extractors, extract } = await (servicesReady ??= openServices());
  const available = hasExtractorPackages && extractors ? { allowed: new Set(await extractors()), extract } : undefined;
  const sourceCapabilities = librarySourceCapabilities(detectWebHostCapabilities(!!fetchSource));
  const hub = createLibraryHub(discoverSourcePlugins(sourceCapabilities, available),
    version, { nativeTransport: !!fetchSource, locale: systemLocale(), mediaStore: store, fetchSource, qualityNetwork,
      supportsMatroskaWindows: !hostPort,
      downloadTransport: native ? 'native' : downloads ? 'stream' : 'unavailable',
      pauseDownloads: async slotId => { await (native ?? downloads)?.pauseAccount(slotId); } });
  hub.subscribeCatalogRevoked(slotId => self.postMessage({ catalogRevoked: slotId }));
  await hub.restorePersistedState();
  return hub;
}

let filters: ReturnType<typeof createPlaybackFilterCatalog> | undefined;
const filterCatalog = () => filters ??= createPlaybackFilterCatalog(discoverPluginEntries(), undefined, playback.grant);

const idle = Promise.resolve();
async function execute(command: LibraryRequest, previousPlayback = idle) {
  const danmaku = () => danmakuReady ??= initializeDanmaku();
  switch (command.method) {
    case 'playbackFilterProviders': return playback.choices('playback-filter', filterCatalog().providers);
    case 'playbackFilterPlans':
      await playback.activate('playback-filter', command.args[0]);
      return filterCatalog().plans(...command.args);
    case 'detectPlaybackCrop': return filterCatalog().detect(...command.args);
    case 'shaderProviders': return playback.choices('video-shader', shaderCatalog(command.args[0]).providers);
    case 'workspaceShaderProviders': {
      const providers = shaderCatalog('webgpu').providers;
      const [select] = command.args;
      if (select !== undefined) {
        if (!providers.some(item => item.id === select)) throw Error('unsupported');
        await playback.activate('video-shader', select);
      }
      return playback.preferences('video-shader', providers);
    }
    case 'workspaceShaderPasses':
    case 'shaderPasses': {
      const [backend, provider, tier, values, slotId] = command.method === 'workspaceShaderPasses'
        ? ['webgpu', ...command.args] as const : command.args;
      const grant = command.method === 'workspaceShaderPasses'
        ? await playback.resume('video-shader', provider) : await playback.activate('video-shader', provider);
      const services = await (servicesReady ??= openServices(false));
      grant.throwIfAborted();
      return shaderCatalog(backend, services.store).passes(provider, tier, values, slotId);
    }
    case 'listVideoMasks': return playback.choices('video-mask', (await danmaku()).listVideoMasks(...command.args));
    case 'configureVideoMask': {
      const grant = command.args[0] ? await playback.activate('video-mask', command.args[0]) : undefined;
      const session = await danmaku();
      grant?.throwIfAborted();
      return session.configureVideoMask(...command.args);
    }
    case 'selectSingleDanmaku': {
      const available = await playback.preferences('danmaku', (await danmaku()).listDanmakuPlugins());
      if (available.length === 1 && !available[0]!.enabled) await playback.activate('danmaku', available[0]!.id);
      return;
    }
    case 'listDanmakuPlugins': return playback.preferences('danmaku', (await danmaku()).listDanmakuPlugins());
    case 'resumeDanmaku':
    case 'activateDanmaku': {
      const grant = command.method === 'resumeDanmaku'
        ? await playback.resume('danmaku', command.args[0]) : await playback.activate('danmaku', command.args[0]);
      const session = await danmaku();
      grant.throwIfAborted();
      return session.activateDanmaku(...command.args);
    }
    case 'commentSettings': return (await danmaku()).commentSettings();
    case 'saveCommentSettings': return (await danmaku()).saveCommentSettings(...command.args);
    case 'findDanmaku': return (await danmaku()).findDanmaku(...command.args);
    case 'loadDanmaku': return (await danmaku()).loadDanmaku(...command.args);
    case 'filterDanmaku': return (await danmaku()).filterDanmaku(...command.args);
  }
  // A file-only worker never needs provider sessions, network access or download polling.
  if (!hubReady && command.method === 'localBookState') {
    hubReady = (servicesReady ??= openServices(false)).then(({ store }) => createLibraryHub([], version, { mediaStore: store }));
  }
  const hub = await (hubReady ??= initialize());
  function manager() {
    const active = native ?? downloads;
    if (!active) throw new Error('unsupported');
    return active;
  }
  async function offline(slotId: string) {
    const eligible = accessibleMediaSlots(await hub.connectionOverview(), 'downloads');
    if (!eligible.some(slot => slot.slotId === slotId)) throw new Error('forbidden');
    return manager();
  }
  async function transfer(key: DownloadKey, current: () => boolean, intent: DownloadItem | string) {
    if (!current()) throw Error('forbidden');
    if (native) {
      const mediaSourceId = typeof intent === 'string' ? await native.resumeSource(key, intent) : intent.mediaSourceId ?? intent.versionId;
      if (!current()) throw Error('forbidden');
      const source = await hub.downloadSource(key.slotId, key.itemId, key.versionId, mediaSourceId);
      if (!current()) throw Error('forbidden');
      return native.start(key, source, intent);
    }
    if (!downloads) throw Error('unsupported');
    return downloads.start(key, async request => {
      await pinOfflinePlayer(request.signal);
      if (!current()) throw Error('forbidden');
      return hub.openDownload(key.slotId, key.itemId, key.versionId, request);
    }, intent);
  }
  switch (command.method) {
    case 'restorePersistedState': return hub.restorePersistedState();
    case 'refreshAccess': return hub.refreshAccess(...command.args);
    case 'refreshPlaybackSettings': return hub.refreshPlaybackSettings(...command.args);
    case 'release': playback.close(); native?.close(); await Promise.all([hub.release(), downloads?.close()]); return;
    case 'setLocale': return hub.setLocale(...command.args);
    case 'resolveDeliveryRoute': return hub.resolveDeliveryRoute(...command.args);
    case 'listPlugins': return hub.listPlugins();
    case 'detectSource': return hub.detectSource(...command.args);
    case 'listPlaybackPlugins': return playback.list();
    case 'setPlaybackPlugin': return playback.set(...command.args);
    case 'setPluginEnabled': return hub.setPluginEnabled(...command.args);
    case 'openDiscoveryCatalog': return hub.openDiscoveryCatalog(...command.args);
    case 'connectSlot': return hub.connectSlot(...command.args);
    case 'beginDeviceSignIn': return hub.beginDeviceSignIn(...command.args);
    case 'beginConnectionFlow': return hub.beginConnectionFlow(...command.args);
    case 'submitConnectionFlow': return hub.submitConnectionFlow(...command.args);
    case 'cancelConnectionFlow': return hub.cancelConnectionFlow(...command.args);
    case 'pollDeviceSignIn': return hub.pollDeviceSignIn(...command.args);
    case 'cancelDeviceSignIn': return hub.cancelDeviceSignIn(...command.args);
    case 'approveDeviceSignIn': return hub.approveDeviceSignIn(...command.args);
    case 'loadAdminView': return hub.loadAdminView(...command.args);
    case 'previewAdminView': return hub.previewAdminView(...command.args);
    case 'saveAdminView': return hub.saveAdminView(...command.args);
    case 'readAdminResource': return hub.readAdminResource(...command.args);
    case 'readAdminImage': return hub.readAdminImage(...command.args);
    case 'browseAdminDirectory': return hub.browseAdminDirectory(...command.args);
    case 'performAdminAction': return hub.performAdminAction(...command.args);
    case 'cancelAdminAction': return hub.cancelAdminAction(...command.args);
    case 'connectionOverview': return hub.connectionOverview();
    case 'setProfileLock': return hub.setProfileLock(...command.args);
    case 'unlockProfile': return hub.unlockProfile(...command.args);
    case 'lockProfiles': return hub.lockProfiles(...command.args);
    case 'listSlots': return hub.listSlots();
    case 'realtimeSlots': return hub.realtimeSlots();
    case 'setPlaybackReceiver': return hub.setPlaybackReceiver(...command.args);
    case 'decodeDeviceCommand': return hub.decodeDeviceCommand(...command.args);
    case 'playbackDevices': return hub.playbackDevices(...command.args);
    case 'receiverMedia': return hub.receiverMedia(...command.args);
    case 'receiverPreview': return hub.receiverPreview(...command.args);
    case 'readDeviceQueue': return hub.readDeviceQueue(...command.args);
    case 'editDeviceQueue': return hub.editDeviceQueue(...command.args);
    case 'playOnDevice': return hub.playOnDevice(...command.args);
    case 'previewOnDevice': return hub.previewOnDevice(...command.args);
    case 'enqueueOnDevice': return hub.enqueueOnDevice(...command.args);
    case 'controlDevice': return hub.controlDevice(...command.args);
    case 'searchSyncItems': return hub.searchSyncItems(...command.args);
    case 'listSyncGroups': return hub.listSyncGroups(...command.args);
    case 'getSyncGroup': return hub.getSyncGroup(...command.args);
    case 'createSyncGroup': return hub.createSyncGroup(...command.args);
    case 'joinSyncGroup': return hub.joinSyncGroup(...command.args);
    case 'leaveSyncGroup': return hub.leaveSyncGroup(...command.args);
    case 'syncClock': return hub.syncClock(...command.args);
    case 'sendSyncAction': return hub.sendSyncAction(...command.args);
    case 'decodeSyncEvent': return hub.decodeSyncEvent(...command.args);
    case 'homeStructure': return hub.homeStructure(...command.args);
    case 'playlistDirectory': return hub.playlistDirectory(...command.args);
    case 'mediaList': return hub.mediaList(...command.args);
    case 'editPlaylist': return hub.editPlaylist(...command.args);
    case 'reviewPlaylistAddition': return hub.reviewPlaylistAddition(...command.args);
    case 'playlistSettings': return hub.playlistSettings(...command.args);
    case 'savePlaylistSettings': return hub.savePlaylistSettings(...command.args);
    case 'reviewListDeletion': return hub.reviewListDeletion(...command.args);
    case 'deleteMediaList': return hub.deleteMediaList(...command.args);
    case 'collectionDirectory': return hub.collectionDirectory(...command.args);
    case 'editCollection': return hub.editCollection(...command.args);
    case 'presentation': return hub.presentation(...command.args);
    case 'saveLibraryOrders': return hub.saveLibraryOrders(...command.args);
    case 'fetchPage': return hub.fetchPage(...command.args);
    case 'libraryPage': return hub.libraryPage(...command.args);
    case 'libraryFilters': return hub.libraryFilters(...command.args);
    case 'resolveMediaLink': return hub.resolveMediaLink(...command.args);
    case 'searchCatalog': return hub.searchCatalog(...command.args);
    case 'searchGroups': return hub.searchGroups();
    case 'saveSearchGroup': return hub.saveSearchGroup(...command.args);
    case 'removeSearchGroup': return hub.removeSearchGroup(...command.args);
    case 'recordSearch': return hub.recordSearch(...command.args);
    case 'clearSearchHistory': return hub.clearSearchHistory(...command.args);
    case 'homeEditor': return hub.homeEditor(...command.args);
    case 'homeCandidates': return hub.homeCandidates(...command.args);
    case 'editHome': return hub.editHome(...command.args);
    case 'updatePresentation': return hub.updatePresentation(...command.args);
    case 'refreshItem': return hub.refreshItem(...command.args);
    case 'setPlayed': return hub.setPlayed(...command.args);
    case 'setCardFavorite': return hub.setCardFavorite(...command.args);
    case 'hideFromResume': return hub.hideFromResume(...command.args);
    case 'liveChannels': return hub.liveChannels(...command.args);
    case 'liveChannelTags': return hub.liveChannelTags(...command.args);
    case 'setChannelFavorite': return hub.setChannelFavorite(...command.args);
    case 'livePrograms': return hub.livePrograms(...command.args);
    case 'liveProgram': return hub.liveProgram(...command.args);
    case 'liveGuideRange': return hub.liveGuideRange(...command.args);
    case 'suggestedPrograms': return hub.suggestedPrograms(...command.args);
    case 'prepareLiveChannel': return hub.withPlaybackTurn(previousPlayback, command.args[0],
      () => hub.prepareLiveChannel(...command.args));
    case 'recordings': return hub.recordings(...command.args);
    case 'recordingTimers': return hub.recordingTimers(...command.args);
    case 'activeRecordingTimer': return hub.activeRecordingTimer(...command.args);
    case 'recordingForProgram': return hub.recordingForProgram(...command.args);
    case 'programTimer': return hub.programTimer(...command.args);
    case 'recordingDefaults': return hub.recordingDefaults(...command.args);
    case 'scheduleRecording': return hub.scheduleRecording(...command.args);
    case 'editRecordingTimer': return hub.editRecordingTimer(...command.args);
    case 'cancelRecordingTimer': return hub.cancelRecordingTimer(...command.args);
    case 'localBookState': return hub.localBookState(...command.args);
    case 'saveLocalBook': return hub.saveLocalBook(...command.args);
    case 'setReadingDirection': return hub.setReadingDirection(...command.args);
    case 'browseBooks': return hub.browseBooks(...command.args);
    case 'browseSlotBooks': return hub.browseSlotBooks(...command.args);
    case 'photo': return hub.photo(...command.args);
    case 'browsePhotos': return hub.browsePhotos(...command.args);
    case 'browseArtists': return hub.browseArtists(...command.args);
    case 'browseMusicGenres': return hub.browseMusicGenres(...command.args);
    case 'browseGenreTracks': return hub.browseGenreTracks(...command.args);
    case 'browseAlbums': return hub.browseAlbums(...command.args);
    case 'browseAudiobooks': return hub.browseAudiobooks(...command.args);
    case 'browseTracks': return hub.browseTracks(...command.args);
    case 'albumTracks': return hub.albumTracks(...command.args);
    case 'instantMix': return hub.instantMix(...command.args);
    case 'lyrics': return hub.lyrics(...command.args);
    case 'readPreference': return hub.readPreference(...command.args);
    case 'writePreference': return hub.writePreference(...command.args);
    case 'qualityDefaults': return hub.qualityDefaults();
    case 'testTransfer': return hub.testTransfer(...command.args);
    case 'cancelTransferTest': return hub.cancelTransferTest(...command.args);
    case 'setQualityDefaults': return hub.setQualityDefaults(...command.args);
    case 'loadMusicQueue': return hub.loadMusicQueue();
    case 'saveMusicQueue': return hub.saveMusicQueue(...command.args);
    case 'prepareTrack': return hub.withPlaybackTurn(previousPlayback, command.args[2],
      () => hub.prepareTrack(...command.args));
    case 'bookManifest': return hub.bookManifest(...command.args);
    case 'downloadsAvailable': return !!(downloads || native);
    case 'listDownloads': return hub.readOffline(command.args[0], () => manager().list(...command.args));
    case 'verifyDownloads': {
      const [slotId] = command.args;
      if (downloads) return hub.readOffline(slotId, current => downloads!.verify(slotId, current));
      // The native store checks file metadata in its list transaction.
      return;
    }
    case 'startDownload': {
      const item = command.args[0];
      return hub.readOffline(item.slotId, current => saveEdition(hub, item, current,
        () => manager().list(item.slotId), file => transfer(file, current, file)));
    }
    case 'resumeDownload': {
      const [key, expected] = command.args;
      return hub.readOffline(key.slotId, current => transfer(key, current, expected));
    }
    case 'pauseDownload': return (await offline(command.args[0].slotId)).pause(...command.args);
    case 'removeDownload': return (await offline(command.args[0].slotId)).remove(...command.args);
    case 'openDownloadedFile': return hub.readOffline(command.args[0].slotId, () => manager().open(...command.args));
    case 'saveOfflinePosition': {
      const [key, position, duration, ended, forward] = command.args;
      return hub.saveOfflinePosition(previousPlayback, key.slotId,
        () => manager().savePosition(key, position, duration, ended), forward || ended);
    }
    case 'reportBookProgress': return hub.reportBookProgress(...command.args);
    case 'selectSlot': return hub.selectSlot(...command.args);
    case 'moveSlot': return hub.moveSlot(...command.args);
    case 'setServerAlias': return hub.setServerAlias(...command.args);
    case 'removeSlot': return hub.removeSlot(...command.args);
    case 'signOut': return hub.signOut();
    case 'browse': return hub.browse(...command.args);
    case 'browseSeries': return hub.browseSeries(...command.args);
    case 'seriesSeasons': return hub.seriesSeasons(...command.args);
    case 'seasonEpisodes': return hub.seasonEpisodes(...command.args);
    case 'missingEpisodes': return hub.missingEpisodes(...command.args);
    case 'nextUp': return hub.nextUp(...command.args);
    case 'videoExtras': return hub.videoExtras(...command.args);
    case 'browseFiles': return hub.browseFiles(...command.args);
    case 'openFileVideo': return hub.openFileVideo(...command.args);
    case 'closeFiles': return hub.closeFiles(...command.args);
    case 'details': return hub.details(...command.args);
    case 'readDanmakuSidecar': return hub.readDanmakuSidecar(...command.args);
    case 'watchSyncDestinations': return hub.watchSyncDestinations();
    case 'setWatchSyncDestination': return hub.setWatchSyncDestination(...command.args);
    case 'listWatchStates': return hub.listWatchStates(...command.args);
    case 'setFavorite': return hub.setFavorite(...command.args);
    case 'flushWatchQueue': return hub.flushWatchQueue();
    case 'prepare': return hub.withPlaybackTurn(previousPlayback, command.args[4]?.slotId, () => hub.prepare(...command.args));
    case 'refreshStream': return hub.refreshStream(...command.args);
    case 'renewMatroskaWindows': return hub.renewMatroskaWindows(...command.args);
    case 'subtitlePair': return hub.subtitlePair(...command.args);
    case 'subtitleFonts': return hub.subtitleFonts(...command.args);
    case 'liveMedia': return hub.liveMedia(...command.args);
    case 'matroskaProxyBase': return hub.matroskaProxyBase(...command.args);
    case 'update': return hub.update(...command.args);
    case 'browseMerged': return hub.browseMerged(...command.args);
    case 'resolvePlayableSources': return hub.resolvePlayableSources(...command.args);
    case 'resolveMergedEntry': return hub.resolveMergedEntry(...command.args);
    case 'discoveryEpisodes': return hub.discoveryEpisodes(...command.args);
  }
  command satisfies never;
  throw new Error('unsupported');
}

const shaderCatalogs = new Map<string, ReturnType<typeof createVideoShaderCatalog>>();
type ShaderStore = Awaited<ReturnType<typeof openServices>>['store'];
const shaderScopes = new WeakMap<ShaderStore, (plugin: string, slot: string) => ReturnType<typeof playbackPluginStorage>>();
function shaderStorage(store: ShaderStore) {
  let scoped = shaderScopes.get(store);
  if (!scoped) {
    scoped = (plugin, slot) => playbackPluginStorage(store, plugin, slot);
    shaderScopes.set(store, scoped);
  }
  return scoped;
}
function shaderCatalog(backend: ShaderBackend, store?: Awaited<ReturnType<typeof openServices>>['store']) {
  const key = backend + (store ? '-playback' : '-memory');
  const current = shaderCatalogs.get(key);
  if (current) return current;
  const catalog = createVideoShaderCatalog(discoverPluginEntries(), backend, backend === 'webgpu' ? detectWebHostCapabilities() : new Set(), {
    scopedStorage: store && shaderStorage(store), appVersion: version, locale: systemLocale(),
    playbackGrant: playback.grant,
  });
  shaderCatalogs.set(key, catalog);
  return catalog;
}

// H-40: Separate slot-lifecycle & playback control lanes from slow browse/search queries so a
// stalled catalog query never blocks playback stop reports or sign-out cleanup.
let authLifecycle = Promise.resolve();
let playbackLane = idle;

function respond(data: LibraryRequest, run: () => Promise<unknown>) {
  void run().then(
    value => {
      if (data.method === 'prepare' || data.method === 'prepareTrack' || data.method === 'prepareLiveChannel'
        || data.method === 'refreshStream') {
        const { accessSignal, ...stream } = value as LibraryStream;
        if (!accessSignal || accessSignal.aborted) return self.postMessage({ id: data.id, error: 'forbidden' });
        const renewed = data.method === 'refreshStream';
        // All renewals of the same host playback ID share one authority.
        if (!renewed) accessSignal.addEventListener('abort',
          () => self.postMessage({ streamRevoked: stream.id }), { once: true });
        return self.postMessage({ id: data.id, value: stream, streamId: stream.id, renewed });
      }
      if (data.method !== 'bookManifest') return self.postMessage({ id: data.id, value });
      // AbortSignal is local to this worker. Install the notification before
      // publishing the signed URL so an immediate relock cannot race delivery.
      const { signal, ...book } = value as LibraryBook;
      if (signal.aborted) return self.postMessage({ id: data.id, error: 'forbidden' });
      signal.addEventListener('abort', () => self.postMessage({ readingRevoked: book.readingId }), { once: true });
      self.postMessage({ id: data.id, value: book, readingId: book.readingId });
    },
    reason => self.postMessage({ id: data.id, error: reason instanceof Error ? reason.message : 'request' }),
  );
}

const reads = new Map<number, AbortController>();
self.onmessage = ({ data }: MessageEvent<LibraryRequest | { hostPort: MessagePort } | { cancelRead: number }>) => {
  if ('cancelRead' in data) {
    reads.get(data.cancelRead)?.abort();
    return;
  }
  if ('hostPort' in data) {
    if (!hubReady && !danmakuReady && !hostPort) hostPort = data.hostPort;
    else data.hostPort.close();
    return;
  }
  const signalAt = requestSignalAt[data.method];
  if (signalAt !== undefined) {
    // Register before waiting for authentication so even a queued request can be cancelled.
    const controller = new AbortController();
    reads.set(data.id, controller);
    data.args[signalAt] = controller.signal;
    // Tuning remains on the ordered playback lane below, including while
    // draining the reply of a cancelled allocation.
    if (data.method !== 'prepareLiveChannel') {
      respond(data, () => authLifecycle.then(() => {
        controller.signal.throwIfAborted();
        return execute(data);
      }).finally(() => reads.delete(data.id)));
      return;
    }
  }
  if (data.method === 'startDownload' || data.method === 'resumeDownload') {
    // Capture the grant before any queued unlock can replace it.
    respond(data, () => execute(data));
    return;
  }
  // Keep the start and cancel of each independent operation on the same
  // lane. A slow sign-in must never move a start behind its cancellation.
  if (data.method === 'cancelDeviceSignIn' || data.method === 'cancelAdminAction'
    || data.method === 'testTransfer' || data.method === 'cancelTransferTest'
    || data.method === 'beginConnectionFlow' || data.method === 'submitConnectionFlow' || data.method === 'cancelConnectionFlow') {
    respond(data, () => execute(data));
    return;
  }
  if (data.method === 'writePreference' || data.method === 'connectSlot' || data.method === 'openDiscoveryCatalog' || data.method === 'beginDeviceSignIn' || data.method === 'pollDeviceSignIn'
    || data.method === 'loadAdminView' || data.method === 'previewAdminView' || data.method === 'saveAdminView' || data.method === 'performAdminAction'
    || data.method === 'removeSlot' || data.method === 'signOut' || data.method === 'setPluginEnabled' || data.method === 'setPlaybackPlugin'
    || data.method === 'setProfileLock' || data.method === 'unlockProfile' || data.method === 'lockProfiles'
    || data.method === 'selectSlot' || data.method === 'moveSlot' || data.method === 'setServerAlias' || data.method === 'saveLibraryOrders'
    || data.method === 'restorePersistedState' || data.method === 'setWatchSyncDestination') {
    // Finish an in-flight sign-in before a closing view relinquishes its session.
    const next = authLifecycle.then(() => execute(data));
    authLifecycle = next.then(() => undefined, () => undefined);
    respond(data, () => next);
    return;
  }
  const capture = data.method === 'prepareTrack' || data.method === 'prepareLiveChannel' || data.method === 'prepare'
    || data.method === 'saveOfflinePosition';
  if (capture || data.method === 'subtitlePair' || data.method === 'update' || data.method === 'setReadingDirection' || data.method === 'saveLocalBook'
    || data.method === 'reportBookProgress' || data.method === 'release') {
    // Capture account-bound work now. The hub waits for the same predecessor
    // before starting it, including when the account was already locked.
    const next = capture ? execute(data, playbackLane) : playbackLane.then(() => execute(data));
    playbackLane = next.then(() => undefined, () => undefined);
    respond(data, () => data.method === 'prepareLiveChannel' ? next.finally(() => reads.delete(data.id)) : next);
    return;
  }
  // Browse/detail/metadata queries wait only for any in-flight sign-in, without blocking each other or stop().
  respond(data, () => authLifecycle.then(() => execute(data)));
};
