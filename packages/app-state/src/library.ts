import { subtitleCatalog, subtitlePairStore, type SubtitlePair } from './subtitle-layout.ts';
import { bookPreferences, checkBookProgress, type BookState, type ReadingDirection } from './reading.ts';
import { newLibraryId } from './library-id.ts';
import { checkSuggestionGroups } from './catalog-suggestions.ts';
import { checkedActionDraftKeys, copyAdminData } from './admin-draft.ts';
import { bindPreview, previewActive, previewSelection, type AdminPreview } from './admin-preview.ts';
import { connectionAddress } from '@mediamanager/host-core/source-runtime';
import { sameDecoderFiles, validDecoderTracks } from '@mediamanager/host-core/decoder-tracks';
import { connectionFlows } from './connection-flows.ts';
import { connectionName, detectServer, serverDisplayName } from './server-probe.ts';
import { WatchSyncEngine, type WatchProgressMutation } from './index.ts';
import type { OfflineProgress } from './offline-model.ts';
import { defaultQualitySettings, measureTransfer, parseQualityDefaults, playbackTier, preferredSeparateVideo,
  type QualityDefaults, type QualityNetwork } from './quality-preferences.ts';
import { readMusicQueue, type SavedMusicQueue } from './music-queue.ts';
import { catalogOrder, videoCandidate, videoGroup } from './catalog-merge.ts';
import { mediaDirectories, type DirectoryTarget, type MediaDirectory } from './media-directory.ts';
import {
  accessibleMediaSlots, canReportPlaybackToSlot, canSyncCrossSourceStateToSlot, createConnectionSlot, isDirectoryOnly, isPersonalMediaSlot, mergeCatalogEntries,
  normalizeProviderIds, providerIdsCompatible,
  resolveDetailTarget, resolveStreamDeliveryRoute, sortByLatestRelease,
  type CatalogCandidate, type ConnectionSlot, type StreamRouteContext,
} from '@mediamanager/host-core';
import {
  createMemoryBackend, createScopedStorage, defaultValuesForSchema, pluginInputValues, schemaInputError,
  AdminPathGrants, adminPathKind, fieldValueError, fileAttachment, isInputField, isUiFieldEnabled, isUiFieldVisible, validImageAttachment, validImagePreview, validateUiSchema, type KeyValueBackend, type ProviderIds, type CrossSourceWatchState,
  isMediaAddress, scopedMediaLink, unfilteredMedia, validMatroskaWindows, validMediaRangeHeaders, type MediaLinkRule, type SourceAdminActionResult, type SourceAdminFormats, type SourceAdminState, type SyncAction, type SourceDeviceCommand, type SourcePlaybackDevice,
  sourceRemoteKeys, validRemoteText, type SourceRemoteInput,
  type SourceCatalogDetail, type SourceDirectAudioProfile, type SourceTrackEntry, type SourceDeviceMedia, type SourceDeviceQueue, type SourceQueueEditCommand,
  type SourceDownloadRequest, type SourceListTarget, type SourceListDeletion, type SourcePlaylistAddition,
  type SourceBookManifest, type SourceBookProgressInput, type SourceDeviceSignIn, type SourceFetch, type SourcePhotoPage,
  type SourceCardPage, type SourceCatalogPage, type SourceDomainCapability, type SourceEpisodeEntry, type SourceMediaCard, type SourceNextUpPage,
  type SourcePlugin, type SourcePluginFieldValues, type SourcePreparedStream, type SourcePrepareOptions, type SourceSubtitleFont, type SourceMatroskaWindows,
  type SourceSeriesDetail, type SourceSession, type SourceVideoDetail, type SourceVideoExtra, type SourceVideoFilter, type UiSchemaDocument, type SourceRealtimeConnection,
} from '@mediamanager/plugin-sdk';
import { checkPreference, type LibraryPersistence, type PreferenceName } from '@mediamanager/sqlite-engine';
import { searchGroupStore } from './search-scope.ts';
import type { SourceCollectionEdit, SourceItemRefreshRequest, SourcePlaylistEdit, SourcePlaylistSettingsChange, SourcePresentationRequest, SourceHomeView, SourceSearchRequest, SourcePresentationPatch, SourceHomeEdit, SourceLibraryRequest, SourceLibrarySort } from '@mediamanager/plugin-sdk';
import { libraryOrders, type LibraryOrders, type OrderedPresentation } from './library-orders.ts';
import type { SourceChannelQuery, SourceEpgProgram, SourceProgramFilter, SourceRecordingEdit, SourceRecordingScheduleRequest, SourceRecordingTimer } from '@mediamanager/plugin-sdk';

export interface RealtimeSlot extends SourceRealtimeConnection {
  slotId: string;
  adminTopics?: readonly string[];
}

export type PlaybackDevice = SourcePlaybackDevice & { slotId: string; canReviewQueue?: boolean };
export type ReviewedDeviceQueue = SourceDeviceQueue & { slotId: string; deviceId: string; deviceRevision: string };
export type DeviceQueueEdit = SourceQueueEditCommand;
/** Some playlist entries name a playable item without pinning an edition. */
export type DeviceItem = Pick<LibraryMovie, 'id' | 'slotId'> & { versionId?: string; media?: SourceDeviceMedia };
export type DeviceTransport = Exclude<SourceDeviceCommand, { type: 'play' | 'enqueue' }>;
type DeviceSession = SourceSession & Required<Pick<SourceSession, 'listPlaybackDevices' | 'sendDeviceCommand'
  | 'setPlaybackReceiver' | 'decodeDeviceCommand'>>;

function hasDevicePlayback(session: SourceSession): session is DeviceSession {
  return Boolean(session.playable && session.userId && session.serverId && session.accountKind === 'user' && !session.isApiKeyAdmin
    && session.realtime?.deviceMessageTypes?.length && session.listPlaybackDevices && session.sendDeviceCommand
    && session.setPlaybackReceiver && session.decodeDeviceCommand && session.prepare && session.details && session.update);
}

type GroupSession = SourceSession & Required<Pick<SourceSession, 'listSyncGroups' | 'getSyncGroup' | 'joinSyncGroup'
  | 'leaveSyncGroup' | 'sendSyncAction' | 'decodeSyncEvent' | 'syncClock'>>;

function hasGroupPlayback(session: SourceSession): session is GroupSession {
  return Boolean(session.playable && session.userId
    && !session.isApiKeyAdmin && session.accountKind !== 'admin-api-key' && session.accountKind !== 'anonymous'
    && session.realtime?.syncMessageTypes?.length && session.listSyncGroups && session.getSyncGroup
    && session.joinSyncGroup && session.leaveSyncGroup && session.sendSyncAction && session.decodeSyncEvent && session.syncClock);
}

export interface RegisteredSourcePluginInfo {
  localizedNames?: Readonly<Record<string, string>>;
  id: string;
  name: string;
  version: string;
  defaultEnabled: boolean;
  enabled: boolean;
  /** A catalog that can be opened without asking for connection details. */
  directDiscovery?: boolean;
  onDemand?: boolean;
  discoverySettings?: Record<string, SourcePluginFieldValues>;
  discoverySlotsWithKey?: string[];
  playable: boolean;
  capabilities: readonly SourceDomainCapability[];
  sourceMark?: string;
  deviceApproval?: SourcePlugin['manifest']['deviceApproval'];
  serverProbe?: SourcePlugin['manifest']['serverProbe'];
  connectionGuide?: SourcePlugin['manifest']['connectionGuide'];
  mediaLinks?: readonly MediaLinkRule[];
  uiSchema?: UiSchemaDocument;
}

export interface ConnectSlotRequest {
  pluginId: string;
  values: SourcePluginFieldValues;
  deviceId: string;
  serverName?: string;
  detectedName?: string;
  reauthenticateSlotId?: string;
  reuseDiscoveryKey?: boolean;
}

export interface DeviceSignInChallenge {
  id: string;
  code: string;
  verificationUrl?: string;
  qrUrl?: string;
  expiresAtMs: number;
  pollIntervalMs: number;
}

interface PendingDeviceSignIn {
  plugin: SourcePlugin;
  input: ConnectSlotRequest;
  challenge: SourceDeviceSignIn;
  controller: AbortController;
  polling?: Promise<ConnectionSlot | undefined>;
}

export type LibraryPage = SourceCatalogPage;
export type LibrarySeriesPage = SourceCatalogPage;
export type LibrarySeries = SourceSeriesDetail & { slotId?: string; canSetPlayed?: boolean };
export type LibraryEpisode = SourceEpisodeEntry;
export type LibraryNextUpPage = SourceNextUpPage;
export type LibraryMovie = SourceVideoDetail & { slotId?: string; canReadDanmakuSidecar?: boolean; canSetPlayed?: boolean };
export type LibraryReceiverMedia =
  | { kind: 'video'; movie: LibraryMovie }
  | { kind: 'audio'; slotId: string; track: SourceTrackEntry; versionId?: string };
export type LibraryStream = SourcePreparedStream & { slotId?: string; renewable?: boolean; mediaReferrer?: string; sourcePluginId?: string;
  /** Local to the owning host. A revoked account cannot keep decoding a buffered stream. */
  accessSignal?: AbortSignal;
  preferredTier?: SourcePrepareOptions['preferredTier'] };
export type LibraryBook = SourceBookManifest & BookState & { slotId: string; readingId: string; signal: AbortSignal };
type WatchItem = Pick<SourceVideoDetail, 'type' | 'providerIds' | 'duration' | 'played' | 'seriesId' | 'seasonId'>;
type WatchOptions = SourcePrepareOptions & { slotId?: string; watchItem?: WatchItem };

function playbackMilliseconds(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function playbackSeconds(value: number) {
  return Number.isFinite(value) && playbackMilliseconds(value * 1000);
}

export interface WatchSyncDestination {
  originSlotId: string;
  targetSlotId: string | null;
  candidates: readonly { slotId: string; label: string; unavailable?: boolean }[];
}

export interface LibraryWatchStates {
  entries: readonly (CrossSourceWatchState & { sourceLabel?: string; editionLabel?: string })[];
  next: number | null;
}

export interface MergedSourceRef {
  slotId: string;
  catalogScope?: string;
  pluginId: string;
  serverName: string;
  username?: string;
  title?: string;
  episodeOrder?: SourceSeriesDetail['episodeOrder'];
  itemId: string;
  playable: boolean;
  restricted?: true;
}

export type VideoSelection = Pick<MergedSourceRef, 'slotId' | 'itemId' | 'pluginId' | 'catalogScope'>
  & Pick<MergedCatalogEntry, 'domain' | 'providerIds'>;

export interface MergedCatalogEntry {
  mediaCard?: SourceMediaCard;
  discoveryDetail?: SourceCatalogDetail;
  unavailableSources?: { slotId: string; label: string }[];
  key: string;
  domain: 'movie' | 'series';
  title: string;
  titleLanguage?: string;
  overviewLanguage?: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview: string;
  posterUrl?: string;
  providerIds: ProviderIds;
  cardSlotId: string;
  cardServerName: string;
  targetSlotId: string;
  targetItemId: string;
  playable: boolean;
  metadataOnlyFallback: boolean;
  playableSources: MergedSourceRef[];
  allSources: MergedSourceRef[];
}

// Kept by the view, never persisted. Preserve each original provider ID set so
// a later conflicting match can repartition an earlier group without data loss.
export interface MergedBrowseCursor {
  scope: string;
  sources: { entries: CatalogCandidate[]; next: number | null; failed: boolean; retryAt?: number; pageCount: number }[];
  retryOnly?: boolean;
}

export interface MergedBrowseResult {
  entries: MergedCatalogEntry[];
  loaded: { scope: string; pages: number[] };
  refreshing?: boolean;
  totalCountKnown: boolean;
  warnings: string[];
  nextOffset: number | null;
  cursor?: MergedBrowseCursor;
  retryCursor?: MergedBrowseCursor;
}

type AccessFailure = 'unauthorized' | 'forbidden' | 'identity-mismatch';

function accessFailure(reason: unknown): AccessFailure | undefined {
  if (reason instanceof Error) {
    const code = reason.message;
    if (code === 'unauthorized' || code === 'forbidden' || code === 'identity-mismatch') return code;
  }
}

interface SlotRuntime {
  slot: ConnectionSlot;
  session: SourceSession;
  grantEpoch?: number;
  /** Replaced when a settings write starts and again on a successful opt-in. */
  proxySelection?: { readonly approved: boolean };
  /** Unpublished sessions whose stop request has not yet settled. */
  releasingPlayback?: Set<string>;
}

export type AdminView = Pick<SourceAdminState, 'schema' | 'values' | 'editableFields' | 'previewFields' | 'actionDraftKeys' | 'asymmetricProtectedFields' | 'pages' | 'document' | 'live' | 'query'> & {
  revision: string; canBrowseDirectories: boolean; canPerformActions: boolean;
  previewActive?: boolean;
};

interface PlaybackBinding {
  liveInput?: boolean;
  subtitles?: ReturnType<typeof subtitleCatalog>;
  access?: AbortController;
  expiresAtMs?: number;
  lease?: { stream: SourcePreparedStream; selectedQualityId: string; preferredTier?: SourcePrepareOptions['preferredTier'];
    pending?: Promise<LibraryStream> };
  /** The source identifies the original selection even after rotating its ticket. */
  windowTicket?: { initialEndpoint: string; active: SourceMatroskaWindows };
  slotId: string;
  sourceSessionId?: string;
  position: number;
  duration?: number;
  paused: boolean;
  tracks?: { audio?: number; subtitle?: number };
  watch?: WatchItem & { itemId: string; versionId: string };
  startedAt?: number;
  lastForwardAt?: number;
  stopping?: Promise<void>;
}

export { newLibraryId };

export function createLibraryHub(
  plugins: readonly SourcePlugin[],
  version: string,
  options: { nativeTransport?: boolean; qualityNetwork?: () => Promise<QualityNetwork | undefined>; mediaStore?: LibraryPersistence; storageBackend?: KeyValueBackend; locale?: string;
    supportsMatroskaWindows?: boolean;
    /** TV can use native API requests while consuming download bodies through the source session. */
    downloadTransport?: 'stream' | 'native' | 'unavailable';
    pauseDownloads?: (slotId: string) => Promise<void>;
    fetchSource?: (address: string, pluginId: string) => SourceFetch; createId?: () => string } = {},
) {
  const { mediaStore, createId = newLibraryId } = options;
  const storageBackend = options.storageBackend ?? createMemoryBackend();
  let defaultLocale = options.locale ?? 'en-US';
  let locale = defaultLocale, metadataLocale = locale, collatorLocale = locale, localeRevision = 0;
  const pluginMap = new Map<string, SourcePlugin>();
  const pluginOrder: string[] = [];
  const enabledPlugins = new Set<string>();
  const disabledPlugins = new Set<string>();

  function savedConnectionName(slot: ConnectionSlot, session?: SourceSession, alias = slot.serverName) {
    // Product plugins generate a placeholder on restore. Keep the saved public name underneath the alias.
    const restored = pluginMap.get(slot.pluginId)?.manifest.serverProbe ? undefined : session?.serverName;
    return connectionName(slot.reportedServerName || restored || slot.serverName, alias);
  }

  for (const plugin of plugins) {
    pluginMap.set(plugin.manifest.id, plugin);
    pluginOrder.push(plugin.manifest.id);
    if (plugin.manifest.defaultEnabled !== false) {
      enabledPlugins.add(plugin.manifest.id);
    }
  }

  const runtimes = new Map<string, SlotRuntime>();
  const locked = new Map<string, SlotRuntime>();
  const accessFailures = new Map<string, AccessFailure>();
  const accessReviews = new Map<string, { controller: AbortController; repeat: boolean; done: Promise<boolean> }>();
  const catalogListeners = new Set<(slotId: string) => void>();
  const retiring = new WeakMap<SlotRuntime, Promise<void>>();
  const protectedSlots = new Set<string>();
  let lockRevision = 0;
  const pendingDeviceSignIns = new Map<string, PendingDeviceSignIn>();
  const starting = new Map<string, { pluginId: string; controller: AbortController }>();
  const reauthenticating = new Map<string, {
    target: ConnectionSlot; revision: number;
    savedLock(session: SourceSession): Promise<boolean>;
    promote(next: ConnectionSlot): Promise<void>;
  }>();
  const disconnecting = new Map<string, Promise<void>>();
  const disabling = new Set<string>();
  const sourceRevisions = new Map<string, symbol>();
  let preferenceRevision = 0;
  const negotiating = new Map<Promise<LibraryStream>, { slotId: string; tuner?: AbortController }>();
  const adminSnapshots = new Map<string, { revision: string; state: SourceAdminState; presentation?: 'form'; account: boolean;
    directories: AdminPathGrants; preview?: AdminPreview; running?: { actionId: string; controller?: AbortController } }>();
  const adminAccess = new Map<string, symbol>();
  const adminPending = new WeakMap<SourceSession, Promise<void>>();
  const pendingWrites = new Map<string, Map<AbortController, string>>();
  const pendingSearches = new Map<string, Set<AbortController>>();
  const receivers = new Map<string, { owner: DeviceSession; enabled: boolean; pending: Promise<void> }>();
  const listDeletions = new Map<string, { revision: string; session: SourceSession; value: SourceListDeletion }>();
  const listAdditions = new Map<string, { revision: string; session: SourceSession; review: string; selection: string }>();
  const transferTests = new Map<string, { id: string; controller: AbortController }>();
  const readingGrants = new Map<string, { readingId: string; controller: AbortController; book?: Pick<SourceBookManifest, 'id' | 'format'> }>();
  const directories = mediaDirectories(createId);
  // The settings list includes locked and temporarily unavailable accounts.
  // Preserve their rank without making their sessions available to readers.
  const priorityOrder: string[] = [];
  const playbackSessions = new Map<string, PlaybackBinding>();
  let queueWrites = Promise.resolve();
  let releaseGeneration = 0;
  let catalogRevision = 0;
  let closed = false;
  const assistance = connectionFlows({
    admin(pluginId, slotId, revision) {
      const slot = runtimes.get(slotId)?.slot;
      if (!slot?.address || slot.pluginId !== pluginId || !slot.capabilities.includes('declarativeAdmin')
        || adminSnapshot(slotId, revision).account) throw Error('forbidden');
      const session = requireAdmin(slotId);
      if (!session.loadAdminState) throw Error('forbidden');
      const grant = adminGrant(slotId, session, false);
      const storage = mediaStore?.scopedPluginStorage(pluginId, slotId, true, slot.loginRevision ?? 0)
        ?? createScopedStorage(storageBackend, pluginId, slotId);
      async function verify() {
        if (mediaStore) await grant.verify();
        grant.check();
      }
      const deny = async () => { throw Error('forbidden'); };
      return { address: slot.address, deviceId: slot.deviceId, verify, storage: {
        async get(key) { await verify(); return storage.get(key); },
        async listKeys() { await verify(); return storage.listKeys(); },
        set: deny, delete: deny,
      } };
    },
    resolve: id => !closed && enabledPlugins.has(id) && !disabling.has(id) ? pluginMap.get(id) : undefined,
    version, locale: () => locale, nativeTransport: options.nativeTransport, fetchSource: options.fetchSource,
  });
  let activeSlotId: string | undefined;
  let watchFlush: Promise<unknown> | undefined;
  let watchFlushRequested = false;
  const watchSync = mediaStore && new WatchSyncEngine(mediaStore, {
    async forwardCrossSourceEvents(hubSlot, events, origins) {
      // Reauthorize after each SQLite read, including the second batch of a
      // long replay. The preference can be changed by another window.
      const routes = await watchRoutes();
      const target = runtimes.get(hubSlot.slotId);
      if (!origins?.length || !target?.session.ingestCrossSourceWatchEvents || !sameWatchAccount(target.slot, hubSlot)
        || !origins.every(id => {
          const origin = runtimes.get(id);
          return origin && routes.destination(origin.slot)?.slotId === hubSlot.slotId;
        })) throw new Error('configuration-changed');
      return target.session.ingestCrossSourceWatchEvents(events);
    },
  }, Date.now, createId);

  function contextFor(pluginId: string, slotId: string, deviceId: string, address?: string, restoring?: ConnectionSlot,
    review?: AbortController) {
    if (closed) throw new Error('closed');
    const controller = review ?? new AbortController();
    const base = address || pluginMap.get(pluginId)?.manifest.networkOrigins?.[0];
    const persisted = mediaStore?.scopedPluginStorage(pluginId, slotId, true, restoring?.loginRevision ?? 0)
      ?? createScopedStorage(storageBackend, pluginId, slotId);
    const staging = !restoring && mediaStore?.scopedPluginStorage(pluginId, slotId);
    // Initial authentication needs a private scope before the slot exists.
    // Once registered, every operation must check the slot inside SQLite
    // because another window can disable or sign it out before the next event.
    function current() {
      return staging && !controller.signal.aborted && !runtimes.has(slotId) && !locked.has(slotId)
        && (starting.get(slotId)?.controller === controller || pendingDeviceSignIns.has(slotId)) ? staging : persisted;
    }
    const storage = staging ? {
      get: (key: string) => current().get(key),
      set: (key: string, value: string) => current().set(key, value),
      delete: (key: string) => current().delete(key),
      listKeys: () => current().listKeys(),
    } : persisted;
    const capabilities = pluginMap.get(pluginId)?.manifest.sourceCapabilities;
    const discovery = capabilities?.includes('metadata') && !capabilities.includes('playback');
    const context = { deviceId, appVersion: version, locale: discovery ? metadataLocale : locale, address,
      ...options.supportsMatroskaWindows && capabilities?.includes('playback') && { supportsMatroskaWindows: true },
      nativeApi: options.nativeTransport === true && !!pluginMap.get(pluginId)?.manifest.nativeApiUserAgent,
      signal: controller.signal, storage,
      fetch: base ? options.fetchSource?.(base, pluginId) : undefined,
    };
    if (!review) starting.set(slotId, { pluginId, controller });
    return context;
  }

  function hasPassword(plugin: SourcePlugin, input: ConnectSlotRequest) {
    return plugin.manifest.uiSchema?.sections.some(section => section.fields.some(field =>
      field.kind === 'secret' && field.autocomplete === 'current-password'
      && typeof input.values[field.id] === 'string' && input.values[field.id]));
  }

  // A disable followed by a fresh enable must not reopen an earlier request.
  // Capture before the first asynchronous read, even before a VM exists.
  function sourceRequest(pluginId: string, onDemand = false) {
    const revision = sourceRevisions.get(pluginId), generation = releaseGeneration;
    function check() {
      if (closed || releaseGeneration !== generation) throw Error('closed');
      if (sourceRevisions.get(pluginId) !== revision || disabling.has(pluginId)
        || !enabledPlugins.has(pluginId) && (!onDemand || disabledPlugins.has(pluginId))) throw Error('forbidden');
    }
    check();
    return check;
  }

  async function checkSourcePreference(pluginId: string) {
    if ((await mediaStore?.listPluginEnabledStates())?.get(pluginId) === false) throw Error('forbidden');
  }

  async function beginAuthentication(plugin: SourcePlugin, id: string, input: ConnectSlotRequest, check: () => void) {
    const address = connectionAddress(plugin.manifest, input.values);
    const targetId = input.reauthenticateSlotId;
    if (!targetId) {
      if (mediaStore) await checkSourcePreference(plugin.manifest.id);
      check();
      return contextFor(plugin.manifest.id, id, input.deviceId, address);
    }
    const revision = lockRevision;
    const slots = mediaStore ? await mediaStore.listConnectionSlots('enabled') : savedSlots();
    check();
    const target = slots.find(slot => slot.slotId === targetId && slot.pluginId === plugin.manifest.id && slot.enabled);
    const active = runtimes.get(targetId) ?? locked.get(targetId);
    if (!target || !enabledPlugins.has(target.pluginId) || disconnecting.has(targetId) ||
        active && !sameConnection(active.slot, target) ||
        [...reauthenticating.values()].some(entry => entry.target.slotId === targetId)) throw new Error('unavailable');
    const context = contextFor(target.pluginId, id, target.deviceId, address);
    const pending = new Map<string, string>();
    let existing = mediaStore?.scopedPluginStorage(target.pluginId, targetId, true, target.loginRevision ?? 0)
      ?? createScopedStorage(storageBackend, target.pluginId, targetId);
    // A replacement session may run in a new provider heap. Expose only its own
    // declared settings record, never an old session or a key in the UI schema.
    const prior = runtimes.get(targetId)?.session;
    const credentialKey = input.reuseDiscoveryKey && !target.playable && prior?.accountKind === 'anonymous'
      ? prior.discoveryCredentialKey : undefined;
    let promoted = false, readingLock = false;
    let committing: Promise<void> | undefined;
    // A login may return another user or even another server at the same URL. Keep all its writes isolated until verified.
    const storage = {
      async get(key: string) {
        if (committing) await committing;
        if (promoted || readingLock || (credentialKey === key && !pending.has(key))) return existing.get(key);
        return pending.get(key) ?? null;
      },
      async listKeys() {
        if (committing) await committing;
        return promoted || readingLock ? existing.listKeys() : [...pending.keys()];
      },
      async set(key: string, value: string) {
        if (committing) await committing;
        if (promoted) return existing.set(key, value);
        if (!key || key.includes('::')) throw new Error('request');
        pending.set(key, value);
      },
      async delete(key: string) {
        if (committing) await committing;
        if (promoted) return existing.delete(key);
        pending.delete(key);
      },
    };
    const commit = async ({ address, username, capabilities }: ConnectionSlot) => {
      if (mediaStore) {
        if (!await mediaStore.confirmConnection(target, { address, username, capabilities, credentials: Object.fromEntries(pending) }))
          throw new Error('unavailable');
        existing = mediaStore.scopedPluginStorage(target.pluginId, targetId, true, (target.loginRevision ?? 0) + 1);
      } else {
        if (!runtimes.has(targetId) && !locked.has(targetId)) throw new Error('unavailable');
        for (const [key, value] of pending) await existing.set(key, value);
      }
      pending.clear();
      promoted = true;
    };
    reauthenticating.set(id, { target, revision, async savedLock(session) {
      // Only after matching the account. Pending login writes must not mask a saved lock.
      readingLock = true;
      try { return await session.profileLockEnabled!(); }
      finally { readingLock = false; }
    }, async promote(next) {
      // A provider can rotate a token after the credential snapshot is taken.
      // Route those operations to the new revision or reject them with the failed commit.
      committing = Promise.resolve().then(() => commit(next));
      try { await committing; }
      finally { committing = undefined; }
    } });
    return { ...context, storage };
  }

  function firstActiveSlot() {
    return priorityOrder.find(id => runtimes.get(id)?.slot.playable) ?? priorityOrder.find(id => runtimes.has(id));
  }

  function visibleSlot(slot: ConnectionSlot) {
    return slot.enabled && enabledPlugins.has(slot.pluginId);
  }

  function syncPriority(slots: readonly ConnectionSlot[]) {
    priorityOrder.splice(0, priorityOrder.length, ...slots.filter(visibleSlot).map(slot => slot.slotId));
  }

  function removeRuntime(slotId: string, retainPriority = false) {
    catalogRevision++;
    accessFailures.delete(slotId);
    revokePersonalAccess(slotId);
    locked.delete(slotId);
    protectedSlots.delete(slotId);
    revokeAdmin(slotId);
    runtimes.delete(slotId);
    const index = priorityOrder.indexOf(slotId);
    if (!retainPriority && index >= 0) priorityOrder.splice(index, 1);
    for (const [sessionId, playback] of playbackSessions) {
      if (playback.slotId === slotId) playbackSessions.delete(sessionId);
    }
    if (activeSlotId === slotId) activeSlotId = firstActiveSlot();
  }

  function sessionCapabilities(plugin: SourcePlugin, session: SourceSession) {
    const declared = plugin.manifest.sourceCapabilities ?? [];
    if (session.accountKind === 'admin-api-key' || session.isApiKeyAdmin) {
      return declared.filter(capability => capability === 'declarativeAdmin' && session.loadAdminState);
    }
    const mayPlay = session.playbackAllowed !== false;
    const music = mayPlay && declared.includes('music') && session.playable && !!session.userId && session.accountKind !== 'anonymous'
      && [session.browseArtists, session.browseAlbums, session.browseTracks, session.albumTracks, session.prepareTrack, session.update]
        .every(method => typeof method === 'function');
    return declared.filter(capability => {
      if (!mayPlay && ['playback', 'devicePlayback', 'qualitySelection', 'syncPlay', 'externalMatroskaProxy', 'streamExtractor'].includes(capability)) return false;
      if (capability === 'syncPlay') return hasGroupPlayback(session);
      if (capability === 'crossSourceSyncHub') return session.accountKind === 'user' && !!session.userId && session.playable
        && typeof session.ingestCrossSourceWatchEvents === 'function' && typeof session.listCrossSourceWatchStates === 'function';
      if (capability === 'devicePlayback') return hasDevicePlayback(session);
      if (capability === 'audioCasting') return music && declared.includes('devicePlayback') && hasDevicePlayback(session);
      if (capability === 'approveDeviceSignIn') return !!session.userId && session.playable
        && session.accountKind !== 'anonymous' && typeof session.approveDeviceSignIn === 'function';
      if (capability === 'profileLock') return !!session.userId && session.accountKind === 'user'
        && !!session.verifyProfilePin && !!session.profileLockEnabled && !!session.setProfileLock;
      if (capability === 'externalMatroskaProxy') return session.playable && !!session.userId && session.accountKind !== 'anonymous'
        && [session.prepare, session.matroskaProxyBase, session.renewMatroskaWindows].every(method => typeof method === 'function');
      if (capability === 'photos') return session.playable && typeof session.browsePhotos === 'function';
      if (capability === 'music') return music;
      if (capability === 'instantMix') return music && typeof session.instantMix === 'function';
      if (capability === 'musicGenres') return music && typeof session.browseMusicGenres === 'function'
        && typeof session.browseGenreTracks === 'function';
      if (capability === 'audiobooks') return music && typeof session.browseAudiobooks === 'function';
      if (capability === 'offlineDownload') return session.playable && !!session.userId && session.accountKind !== 'anonymous'
        && options.downloadTransport !== 'unavailable'
        && typeof (options.downloadTransport === 'native' ? session.downloadSource : session.openDownload) === 'function';
      if (capability === 'transferTest') return session.playable && !!session.userId && session.accountKind === 'user'
        && typeof session.sampleTransfer === 'function';
      if (capability === 'streamExtractor') return session.playable && declared.includes('urlResolver')
        && [session.resolveMediaLink, session.details, session.prepare].every(method => typeof method === 'function');
      if (capability === 'vfs') return session.playable && declared.includes('playback') &&
        [session.listDirectory, session.selectVfsVideo, session.details, session.prepare].every(method => typeof method === 'function');
      if (capability === 'liveTvDvr') return session.listChannels && session.epgGrid;
      if (capability === 'manageRecordings') return session.scheduleRecording && session.cancelRecordingTimer;
      if (capability === 'declarativeAccount') return !!session.userId && session.accountKind === 'user' && !!session.loadAccountState;
      if (capability === 'declarativeItemAdmin') return !!session.userId && session.accountKind !== 'anonymous' && !!session.loadItemAdminState;
      return capability !== 'declarativeAdmin' || session.loadAdminState;
    });
  }

  async function refreshCatalogLocales() {
    const revision = ++localeRevision;
    const read = async (key: PreferenceName) => {
      try { return await (mediaStore ? mediaStore.readPreference(key) : storageBackend.get('library.' + key)); }
      catch { return null; }
    };
    const [ui, metadata, collator] = await Promise.all([
      read('ui_locale'), read('metadata_locale'), read('collator_locale'),
    ]);
    if (localeRevision !== revision) return;
    locale = ui && ui !== 'system' ? ui : defaultLocale;
    metadataLocale = metadata && metadata !== 'follow-ui' ? metadata : locale;
    collatorLocale = collator && collator !== 'follow-ui' ? collator : locale;
  }

  function grantSlot(slot: ConnectionSlot, grant: Pick<ConnectionSlot, 'username' | 'capabilities' | 'playbackAllowed'>) {
    const { playbackAllowed: _, ...account } = slot;
    return { ...account, username: grant.username, capabilities: grant.capabilities,
      ...grant.playbackAllowed === false && { playbackAllowed: false } };
  }

  function restoredSlot(slot: ConnectionSlot, plugin: SourcePlugin, session: SourceSession) {
    const userId = session.accountKind === 'anonymous' ? undefined : session.userId;
    if (session.serverId !== slot.serverId || userId !== slot.userId) return;
    const admin = session.accountKind === 'admin-api-key' || session.isApiKeyAdmin === true;
    if (admin !== slot.isApiKeyAdmin || (!admin && session.playable !== slot.playable)) return;
    const capabilities = sessionCapabilities(plugin, session);
    if (slot.capabilities.includes('profileLock') && !capabilities.includes('profileLock')) return;
    const username = session.reviewAccess && typeof session.username === 'string' && session.username.trim()
      ? session.username : slot.username;
    const playbackAllowed = session.playbackAllowed === false ? false : undefined;
    return username === slot.username && slot.playbackAllowed === playbackAllowed && capabilities.length === slot.capabilities.length
      && capabilities.every(capability => slot.capabilities.includes(capability)) ? slot : grantSlot(slot, { username, capabilities, playbackAllowed });
  }

  async function restorePersistedState() {
    if (!mediaStore) return;
    const revision = preferenceRevision, generation = releaseGeneration;
    const fresh = () => !closed && revision === preferenceRevision && generation === releaseGeneration;
    await refreshCatalogLocales();
    const preferences = await mediaStore.listPluginEnabledStates();
    if (!fresh()) return;
    const revocations: Promise<void>[] = [];
    disabledPlugins.clear();
    for (const [id, plugin] of pluginMap) {
      if (preferences.get(id) === false) disabledPlugins.add(id);
      if (preferences.get(id) ?? (plugin.manifest.defaultEnabled !== false)) enabledPlugins.add(id);
      else if (enabledPlugins.delete(id)) {
        sourceRevisions.set(id, Symbol());
        revocations.push(cancelSourceRequests(id));
      }
    }
    await Promise.all(revocations);
    const slots = await mediaStore.listConnectionSlots('enabled');
    if (!fresh()) return;
    const eligible = slots.filter(visibleSlot);
    const admitted = new Map(eligible.map(slot => [slot.slotId, slot] as const));
    for (const id of accessFailures.keys()) if (!admitted.has(id)) accessFailures.delete(id);
    for (const id of [...runtimes.keys(), ...locked.keys()]) {
      if (!fresh()) return;
      const runtime = runtimes.get(id) ?? locked.get(id);
      const saved = admitted.get(id);
      if (!runtime || (saved && sameConnection(runtime.slot, saved))) continue;
      await retire(runtime);
      if ((runtimes.get(id) ?? locked.get(id)) !== runtime) continue;
      removeRuntime(id);
      await runtime.session.dispose?.();
    }
    for (const slot of eligible) {
      if (!fresh()) return;
      if (disabling.has(slot.pluginId) || starting.has(slot.slotId) || disconnecting.has(slot.slotId)) continue;
      const existing = runtimes.get(slot.slotId) ?? locked.get(slot.slotId);
      if (existing) {
        // A different window may have edited the display name without changing the session.
        existing.slot = { ...existing.slot, ...savedConnectionName(slot, existing.session) };
        if (existing.slot.capabilities.includes('profileLock')) {
          const enabled = await existing.session.profileLockEnabled!().catch(() => true);
          if (enabled && runtimes.get(slot.slotId) === existing && !protectedSlots.has(slot.slotId)) {
            await suspendProfile(existing);
          } else if (!enabled && runtimes.get(slot.slotId) === existing) protectedSlots.delete(slot.slotId);
        }
        continue;
      }
      const plugin = pluginMap.get(slot.pluginId);
      if (!plugin?.restore) continue;
      let session: SourceSession | undefined;
      accessFailures.delete(slot.slotId);
      try {
        const context = contextFor(slot.pluginId, slot.slotId, slot.deviceId, slot.address, slot);
        session = await plugin.restore(context);
        const restored = restoredSlot(slot, plugin, session);
        if (context.signal.aborted) continue;
        if (!restored) throw new Error('identity-mismatch');
        if (!await mediaStore.confirmConnection(restored, restored !== slot)) continue;
        const protect = restored.capabilities.includes('profileLock') && await session.profileLockEnabled!().catch(() => true);
        if (context.signal.aborted) continue;
        if (protect) protectedSlots.add(slot.slotId);
        let names = savedConnectionName(slot, session);
        if (!protect && isPersonalMediaSlot(slot) && plugin.manifest.serverProbe && slot.address &&
          (slot.reportedServerName ?? slot.serverName) === session.serverName) {
          const label = await serverDisplayName(slot.address, plugin, options.fetchSource).catch(() => undefined);
          if (context.signal.aborted) continue;
          if (label && label !== session.serverName) {
            names = connectionName(label, slot.reportedServerName ? slot.serverName : undefined);
            if (!await mediaStore.setConnectionName(slot.slotId, names.serverName, names.reportedServerName)) continue;
          }
        }
        if (context.signal.aborted || !visibleSlot(slot)) continue;
        (protect ? locked : runtimes).set(slot.slotId, { slot: { ...restored, ...names }, session });
        session = undefined;
      } catch (reason) {
        // A failed probe must not block other accounts. Publish only the
        // recovery code, never a provider's response or error details.
        const failure = accessFailure(reason);
        if (failure && !starting.get(slot.slotId)?.controller.signal.aborted) accessFailures.set(slot.slotId, failure);
      }
      finally { starting.delete(slot.slotId); await session?.dispose?.(); }
    }
    const savedActive = await mediaStore.activeSlot();
    if (!fresh()) return;
    syncPriority(eligible);
    activeSlotId = savedActive && runtimes.has(savedActive) ? savedActive : firstActiveSlot();
    flushWatchQueue();
  }

  function pluginInfos(): RegisteredSourcePluginInfo[] {
    return pluginOrder.map(id => {
      const plugin = pluginMap.get(id)!;
      const caps = plugin.manifest.sourceCapabilities ?? [];
      const schema = plugin.manifest.uiSchema;
      const directDiscovery = !caps.includes('playback') && caps.includes('catalog') && caps.includes('metadata')
        && !schemaInputError(schema, defaultValuesForSchema(schema));
      const discoverySettings = directDiscovery ? Object.fromEntries([...runtimes.values()]
        .filter(({ slot, session }) => slot.pluginId === id && session.discoverySettings && session.accountKind === 'anonymous')
        .map(({ slot, session }) => [slot.slotId, Object.fromEntries((schema?.sections ?? []).flatMap(section =>
          section.fields.filter(field => isInputField(field) && field.kind !== 'secret')
            .map(field => [field.id, session.discoverySettings![field.id]]))) ])) : undefined;
      return {
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        ...(plugin.manifest.localizedNames && { localizedNames: plugin.manifest.localizedNames }),
        version: plugin.manifest.version,
        defaultEnabled: plugin.manifest.defaultEnabled !== false,
        enabled: enabledPlugins.has(id),
        ...directDiscovery && { directDiscovery, discoverySettings, onDemand: !enabledPlugins.has(id) && !disabledPlugins.has(id),
          discoverySlotsWithKey: Object.keys(discoverySettings ?? {}).filter(slotId => runtimes.get(slotId)?.session.discoveryCredentialKey) },
        playable: caps.includes('playback'),
        capabilities: caps,
        sourceMark: plugin.manifest.sourceMark,
        ...(plugin.manifest.deviceApproval && { deviceApproval: plugin.manifest.deviceApproval }),
        serverProbe: plugin.manifest.serverProbe,
        ...plugin.manifest.connectionGuide && { connectionGuide: plugin.manifest.connectionGuide },
        mediaLinks: plugin.manifest.mediaLinks,
        uiSchema: plugin.manifest.uiSchema,
      };
    });
  }

  function orderedSlots(): ConnectionSlot[] {
    return priorityOrder.map(id => runtimes.get(id)?.slot).filter((slot): slot is ConnectionSlot => Boolean(slot));
  }

  function savedSlots() {
    return priorityOrder.map(id => (runtimes.get(id) ?? locked.get(id))?.slot)
      .filter((slot): slot is ConnectionSlot => Boolean(slot));
  }

  async function pauseTransfers(runtime: SlotRuntime) {
    if (runtime.slot.capabilities.includes('offlineDownload')) await options.pauseDownloads?.(runtime.slot.slotId);
  }

  function suspendProfile(runtime: SlotRuntime) {
    const id = runtime.slot.slotId;
    runtime.grantEpoch = (runtime.grantEpoch ?? 0) + 1;
    // Capture the active reports synchronously, then revoke access before any network wait.
    const stopping = Promise.allSettled([stopPlayback(id), pauseTransfers(runtime)]).then(() => {});
    removeRuntime(id, true);
    protectedSlots.add(id);
    locked.set(id, runtime);
    return stopping;
  }

  type VideoIdentity = Pick<SourceMediaCard, 'id' | 'title' | 'providerIds' | 'episodeOrder'>;

  function checkCatalogPage(page: { entries: readonly VideoIdentity[]; next: number | null; total?: number }, offset: number, mixed = false) {
    if (!Array.isArray(page.entries) || page.next !== null && (!Number.isSafeInteger(page.next)
      || page.next <= offset || page.next < offset + page.entries.length)
      || page.total !== undefined && (!Number.isSafeInteger(page.total) || page.total < 0
        || page.entries.length && page.total < offset + page.entries.length
        || page.next !== null && page.next >= page.total)) throw new Error('response');
    const seen = new Set<string>();
    for (const row of page.entries) {
      if (typeof row?.id !== 'string' || !row.id.trim() || typeof row.title !== 'string' || !row.title.trim()) throw new Error('response');
      const key = mixed ? JSON.stringify(['domain' in row ? row.domain : 'kind' in row ? row.kind : null, row.id]) : row.id;
      if (seen.has(key)) throw new Error('response');
      seen.add(key);
    }
  }

  function catalogIdentity(row: VideoIdentity, domain: 'movie' | 'series',
    { resume, readOnly }: { resume?: boolean; readOnly?: boolean } = {}) {
    // Continue watching can mix movies, recordings and episodes. Only a
    // typed movie from that shelf can seed an external movie ID lookup.
    if ('kind' in row ? row.kind !== domain : resume) return false;
    if ('missing' in row && row.missing) return false;
    // A series is a folder. A read-only account can still supply artwork,
    // but an individual denied movie must never become a playable edition.
    return readOnly || domain === 'series' || !('playable' in row && row.playable === false);
  }

  async function rememberVideos(runtime: SlotRuntime, domain: 'movie' | 'series', rows: readonly VideoIdentity[], cachedAt: number) {
    if (!mediaStore || !rows.length || !isPersonalMediaSlot(runtime.slot) || runtime.session.playbackAllowed === false
      || runtimes.get(runtime.slot.slotId) !== runtime) return;
    // Keep only the identity and source layout. Artwork, playback state and search text stay out of the index.
    const entries = rows.map(entry => ({ itemId: entry.id, title: entry.title, catalogScope: runtime.session.catalogScope,
      ...domain === 'series' && { episodeOrder: catalogOrder(entry.episodeOrder) },
      providerIds: normalizeProviderIds(entry.providerIds) }));
    await mediaStore.rememberCatalog(runtime.slot.slotId, domain, entries, cachedAt, 15 * 60_000, runtime.slot);
  }

  function checkSelection(runtime: SlotRuntime, domain: VideoSelection['domain'], id: string, selection?: VideoSelection) {
    if (selection && (selection.domain !== domain || selection.itemId !== id || selection.slotId !== runtime.slot.slotId
      || selection.pluginId !== runtime.slot.pluginId
      || selection.catalogScope !== runtime.session.catalogScope))
      throw new Error('configuration-changed');
  }

  async function confirmVideo(runtime: SlotRuntime, selection: VideoSelection, detail: VideoIdentity, cachedAt: number) {
    if (detail.id !== selection.itemId) throw new Error('response');
    const expected = normalizeProviderIds(selection.providerIds), actual = normalizeProviderIds(detail.providerIds);
    // A rescan can reassign an item between reading the card and opening its
    // edition. Missing optional fields are not evidence of a reassignment.
    if (!Object.keys(expected).some(key => actual[key as keyof ProviderIds]) || providerIdsCompatible(expected, actual)) return;
    // Repair the short-lived lookup so reopening discovery can find another
    // copy. Never attach the old selection's artwork or progress to this one.
    await rememberVideos(runtime, selection.domain, [detail], cachedAt).catch(() => {});
    throw new Error('configuration-changed');
  }

  function readCardPage(runtime: SlotRuntime, owner: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<SourceCardPage>) {
    const { signal, run } = catalogRead([runtime.slot.slotId], owner, 'forbidden');
    return run(() => readCards(runtime, read, signal));
  }

  async function readCards(runtime: SlotRuntime, read: (signal: AbortSignal) => Promise<SourceCardPage>, signal: AbortSignal) {
    const { slotId } = runtime.slot;
    const grant = personalGrant(slotId, 'online'), cachedAt = Date.now();
    await grant.verify();
    if (!grant.current()) throw new Error('forbidden');
    signal.throwIfAborted();
    const page = await read(signal);
    signal.throwIfAborted();
    await grant.verify();
    signal.throwIfAborted();
    if (!grant.current()) throw new Error('forbidden');
    checkSuggestionGroups(page);
    if (mediaStore && page.entries.length) {
      const videos = page.entries.filter(row => !row.missing && row.id?.trim() && row.title?.trim());
      // Series are navigable folders. Only a movie requires direct playability on the card.
      await Promise.all([
        rememberVideos(runtime, 'movie', videos.filter(row => row.kind === 'movie' && row.playable), cachedAt),
        rememberVideos(runtime, 'series', videos.filter(row => row.kind === 'series'), cachedAt),
      ]).catch(() => { /* An unavailable local index must not hide a successful online page. */ });
      signal.throwIfAborted();
      if (!grant.current()) throw new Error('forbidden');
    }
    return page;
  }

  async function catalogPage(runtime: SlotRuntime, domain: 'movie' | 'series', search: string, offset: number, resume = false,
    order?: import('@mediamanager/plugin-sdk').SourceDiscoveryOrder, batch?: ReturnType<typeof catalogAccess>, owner?: AbortSignal) {
    const access = batch ?? catalogAccess([runtime], owner);
    if (!batch) await access.verify();
    access.check();
    const cachedAt = Date.now();
    const language = runtime.slot.playable ? undefined : metadataLocale;
    const read = async () => domain === 'movie'
      ? runtime.session.browseMovies?.(search, offset, resume, language, order, access.signal)
      : runtime.session.browseSeries?.(search, offset, language, order, access.signal);
    const page = await (batch ? read() : access.run(read));
    if (!page) throw new Error('unsupported');
    access.check();
    checkCatalogPage(page, offset, resume);
    const readOnly = !runtime.slot.playable || runtime.session.playbackAllowed === false;
    const entries = page.entries.filter(row => catalogIdentity(row, domain, { resume, readOnly }));
    // The local discovery index is optional, just as on the home shelf.
    // Never hide a valid online listing on quota or write contention. Keep
    // the account and cancellation checks after the asynchronous write.
    if (!readOnly) await rememberVideos(runtime, domain, entries, cachedAt).catch(() => undefined);
    if (!batch) await access.verify();
    access.check();
    return resume || entries.length === page.entries.length ? page : { ...page, entries };
  }

  function sameWatchAccount(left: ConnectionSlot, right: ConnectionSlot) {
    return left.slotId === right.slotId && left.pluginId === right.pluginId && left.deviceId === right.deviceId
      && left.userId === right.userId && left.serverId === right.serverId;
  }

  function sameConnection(left: ConnectionSlot, right: ConnectionSlot) {
    return sameWatchAccount(left, right) && left.loginRevision === right.loginRevision
      && left.address === right.address && left.playable === right.playable
      && left.isApiKeyAdmin === right.isApiKeyAdmin;
  }

  async function watchRoutes() {
    const [saved, choices] = await Promise.all([accountSnapshot(), mediaStore?.watchSyncDestinations()]);
    const preferences = new Map(choices);
    // Choose against saved accounts. A failed restore or a PIN lock must
    // neither select a different recipient nor lose an offline upload.
    const accounts = [...saved.values()].filter(slot => isPersonalMediaSlot(slot) && slot.userId);
    function eligible(slot: ConnectionSlot) {
      return !closed && !disconnecting.has(slot.slotId) && !disabling.has(slot.pluginId);
    }
    function authorized(slot: ConnectionSlot) {
      const current = runtimes.get(slot.slotId);
      return eligible(slot) && !!current && sameConnection(slot, current.slot)
        && accounts.some(account => sameConnection(account, slot));
    }
    function online(slot: ConnectionSlot) {
      const runtime = runtimes.get(slot.slotId);
      return authorized(slot) && !!runtime?.session.ingestCrossSourceWatchEvents
        && runtime.slot.capabilities.includes('crossSourceSyncHub');
    }
    function recipients(origin: ConnectionSlot) {
      return accounts.filter(slot => slot.serverId !== origin.serverId
        && canSyncCrossSourceStateToSlot(origin.slotId, slot)
        && pluginMap.get(slot.pluginId)?.manifest.sourceCapabilities?.includes('crossSourceSyncHub'));
    }
    function candidates(origin: ConnectionSlot) {
      return mediaStore && authorized(origin) ? recipients(origin) : [];
    }
    function selected(origin: ConnectionSlot, options: ConnectionSlot[], queueOffline: boolean) {
      const preferred = preferences.get(origin.slotId);
      const target = preferred === undefined && options.length === 1 ? options[0]
        : options.find(slot => slot.slotId === preferred);
      if (target && eligible(target) && (queueOffline || online(target))) return target;
    }
    function destination(origin: ConnectionSlot, queueOffline = false) {
      return selected(origin, candidates(origin), queueOffline);
    }
    // A disconnected profile can write only to its existing outbox. Sending
    // still requires both accounts to be online and authorized at flush time.
    function offlineRoute(slotId: string, grant: ReturnType<typeof personalGrant>) {
      const origin = saved.get(slotId);
      if (!mediaStore || !origin || !grant.accepts(saved)) return;
      const target = selected(origin, recipients(origin), true);
      if (target) return { origin, target };
    }
    function history(origin: ConnectionSlot) {
      return online(origin) ? origin : destination(origin);
    }
    return { candidates, destination, online, authorized, history, offlineRoute };
  }

  function slotLabel(slot: ConnectionSlot) {
    return slot.username ? `${slot.serverName} · ${slot.username}` : slot.serverName;
  }

  function flushWatchQueue() {
    if (closed || !mediaStore || !watchSync) return;
    watchFlushRequested = true;
    watchFlush ??= (async () => {
      try {
        while (watchFlushRequested && !closed) {
          watchFlushRequested = false;
          try {
            const routes = await watchRoutes();
            const slots = orderedSlots();
            const originsByHub = new Map<string, string[]>();
            for (const origin of slots.filter(isPersonalMediaSlot)) {
              const target = routes.destination(origin);
              if (!target) continue;
              const origins = originsByHub.get(target.slotId) ?? [];
              origins.push(origin.slotId);
              originsByHub.set(target.slotId, origins);
            }
            await watchSync.flushOfflineQueue(slots, originsByHub);
          } catch { /* Retry only if another write or reconnect requested a flush. */ }
        }
      } finally {
        // Clear in the same turn as the last flag check. A chained promise
        // handler could otherwise absorb a request after the loop had exited.
        watchFlush = undefined;
      }
    })();
    return watchFlush;
  }

  async function watchTargets(origin: ConnectionSlot, queueOffline = false) {
    const target = (await watchRoutes()).destination(origin, queueOffline);
    return target ? [target] : [];
  }

  function watchMutation(slot: ConnectionSlot, itemId: string, versionId: string, item: WatchItem,
    positionSeconds: number, played: boolean, updatedAt = Date.now()): WatchProgressMutation {
    return { originSlot: slot, itemId, mediaSourceId: versionId, editionKey: versionId, domain: item.type,
      ...item.type === 'episode' && { seriesId: item.seriesId, seasonId: item.seasonId },
      providerIds: item.providerIds, positionSeconds,
      durationSeconds: Number.isFinite(item.duration) ? Math.max(0, item.duration) : 0, played, updatedAt };
  }

  function playbackSlotId(slotId?: string) {
    return slotId ?? activeSlotId ?? priorityOrder.find(candidate => runtimes.get(candidate)?.slot.playable);
  }

  function requirePlayable(slotId?: string): SlotRuntime {
    const id = playbackSlotId(slotId);
    const runtime = id ? runtimes.get(id) : undefined;
    if (!runtime || !runtime.slot.playable) throw new Error('unauthorized');
    if (retiring.has(runtime)) throw new Error('forbidden');
    return runtime;
  }

  // Share the snapshot only among calls already waiting when the read starts.
  // Never reuse an in-flight query for a later publication check.
  let pendingAccounts: Promise<ReadonlyMap<string, ConnectionSlot>> | undefined;
  function accountSnapshot() {
    return pendingAccounts ??= Promise.resolve().then(async () => {
      pendingAccounts = undefined;
      const saved = mediaStore ? await mediaStore.listConnectionSlots('enabled') : savedSlots();
      return new Map(saved.filter(visibleSlot).map(slot => [slot.slotId, slot] as const));
    });
  }

  type AccountPurpose = 'online' | 'downloads' | 'catalog';
  // SQLite can change in another window, and a lock/unlock can reuse the same runtime.
  function personalGrant(slotId: string, purpose: AccountPurpose) {
    const runtime = runtimes.get(slotId), epoch = runtime?.grantEpoch, generation = releaseGeneration;
    const scope = runtime?.session.catalogScope, mayPlay = runtime?.session.playbackAllowed !== false;
    let previous: ConnectionSlot | undefined;
    function current() {
      return !closed && generation === releaseGeneration && !disconnecting.has(slotId) && !locked.has(slotId)
        && runtimes.get(slotId) === runtime && runtime?.grantEpoch === epoch
        && (purpose === 'downloads' || runtime?.session.catalogScope === scope && (runtime?.session.playbackAllowed !== false) === mayPlay)
        && (runtime ? !retiring.has(runtime) && visibleSlot(runtime.slot) && !disabling.has(runtime.slot.pluginId) : purpose === 'downloads');
    }
    function accepts(accounts: ReadonlyMap<string, ConnectionSlot>) {
      const saved = accounts.get(slotId);
      if (!saved || !current() || disabling.has(saved.pluginId) || !visibleSlot(saved) || saved.isApiKeyAdmin) return false;
      for (const identity of [previous, runtime?.slot]) {
        if (identity && (!sameConnection(identity, saved) || purpose !== 'downloads' &&
          identity.capabilities.includes('playback') !== saved.capabilities.includes('playback'))) return false;
      }
      if (purpose !== 'catalog') {
        const candidates = runtime ? [saved, runtime.slot] : [saved];
        if (accessibleMediaSlots({ slots: candidates, unavailable: runtime ? [] : [slotId] }, purpose).length !== candidates.length) return false;
      }
      previous = saved;
      return true;
    }
    async function verify() {
      if (!current() || !accepts(await accountSnapshot())) throw new Error('forbidden');
    }
    return { current, accepts, verify };
  }

  // A single query may be reading several accounts. Revoking any participant
  // cancels the entire snapshot without disturbing unrelated reads.
  function catalogRead(slots: readonly string[], owner?: AbortSignal, revoked = 'unavailable') {
    const active = new AbortController();
    const signal = owner ? AbortSignal.any([owner, active.signal]) : active.signal;
    async function run<T>(read: () => Promise<T>) {
      signal.throwIfAborted();
      for (const id of slots) {
        const searches = pendingSearches.get(id) ?? new Set<AbortController>();
        searches.add(active);
        pendingSearches.set(id, searches);
      }
      // Plugins that ignore cancellation must not hold up the caller. The
      // caller also checks the signal before caching any late response.
      let abort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        abort = () => reject(owner?.aborted ? owner.reason : new Error(revoked));
        signal.addEventListener('abort', abort, { once: true });
      });
      try { return await Promise.race([read(), aborted]); }
      finally {
        signal.removeEventListener('abort', abort);
        for (const id of slots) {
          const searches = pendingSearches.get(id);
          if (searches?.delete(active) && !searches.size) pendingSearches.delete(id);
        }
      }
    }
    return { signal, run };
  }

  function catalogAccess(sources: readonly SlotRuntime[], owner?: AbortSignal) {
    const read = catalogRead(sources.map(runtime => runtime.slot.slotId), owner);
    const grants = sources.map(({ slot }) => personalGrant(slot.slotId, 'catalog'));
    function check() {
      owner?.throwIfAborted();
      if (read.signal.aborted) throw new Error('unavailable');
      if (sources.some((runtime, index) => runtimes.get(runtime.slot.slotId) !== runtime || !grants[index]!.current()))
        throw new Error('unavailable');
    }
    async function verify() {
      check();
      const accounts = await accountSnapshot();
      if (grants.some(grant => !grant.accepts(accounts))) throw new Error('unavailable');
      check();
    }
    return { check, verify, ...read };
  }

  async function withPersonalAccess<T>(slotId: string, purpose: AccountPurpose,
    read: (current: () => boolean) => Promise<T>, discard?: (result: T) => void): Promise<T> {
    const grant = personalGrant(slotId, purpose);
    await grant.verify();
    if (!grant.current()) throw new Error('forbidden');
    const value = await read(grant.current);
    try {
      await grant.verify();
      if (!grant.current()) throw new Error('forbidden');
    } catch (error) { discard?.(value); throw error; }
    return value;
  }

  function readOffline<T>(slotId: string, read: (current: () => boolean) => Promise<T>, discard?: (result: T) => void) {
    return withPersonalAccess(slotId, 'downloads', read, discard);
  }

  function readLibraryPage<T>(slotId: string, purpose: 'online' | 'catalog', owner: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T>) {
    const { signal, run } = catalogRead([slotId], owner, 'forbidden');
    return run(() => withPersonalAccess(slotId, purpose, async () => {
      signal.throwIfAborted();
      const page = await read(signal);
      signal.throwIfAborted();
      return page;
    }));
  }

  // Capture before the worker waits on a previous report or negotiation. A
  // queued request cannot inherit a later unlock, login or implicit account.
  async function withPlaybackTurn<T>(previous: Promise<void>, slotId: string | undefined, run: () => Promise<T>,
    purpose: 'online' | 'downloads' = 'online') {
    const id = playbackSlotId(slotId);
    const grant = id && personalGrant(id, purpose);
    const admitted = grant && grant.current();
    await previous;
    if (!grant || !admitted || !grant.current() || playbackSlotId(slotId) !== id) throw new Error('forbidden');
    // Online preparation performs its own persisted check before contacting
    // the provider. A local position write has no preparation step.
    if (purpose === 'downloads') {
      await grant.verify();
      if (!grant.current()) throw new Error('forbidden');
    }
    return run();
  }

  function revokeReader(slotId: string) {
    const active = readingGrants.get(slotId);
    readingGrants.delete(slotId);
    active?.controller.abort();
  }

  function cancelTuning(slotId?: string) {
    for (const attempt of negotiating.values()) {
      if (slotId === undefined || attempt.slotId === slotId) attempt.tuner?.abort();
    }
  }

  function revokePersonalAccess(slotId: string, keepReview = false) {
    if (!keepReview) accessReviews.get(slotId)?.controller.abort();
    cancelTuning(slotId);
    for (const binding of playbackSessions.values()) {
      if (binding.slotId === slotId) binding.access?.abort();
    }
    listDeletions.delete(slotId);
    listAdditions.delete(slotId);
    revokeReader(slotId);
    transferTests.get(slotId)?.controller.abort();
    transferTests.delete(slotId);
    directories.revoke(slotId);
    const searches = pendingSearches.get(slotId);
    pendingSearches.delete(slotId);
    if (searches) for (const controller of searches) controller.abort(new Error('forbidden'));
    const writes = pendingWrites.get(slotId);
    pendingWrites.delete(slotId);
    if (writes) for (const controller of writes.keys()) controller.abort();
  }

  async function withRevocableWrite<T>(slotId: string, kind: 'list' | 'recording' | 'presentation' | 'approval' | 'device',
    write: (session: SourceSession, signal: AbortSignal) => Promise<T>) {
    const writes = pendingWrites.get(slotId) ?? new Map<AbortController, string>();
    if (kind !== 'recording' && kind !== 'device' && [...writes.values()].includes(kind)) throw new Error('configuration-changed');
    if (kind === 'list') { listDeletions.delete(slotId); listAdditions.delete(slotId); }
    const active = new AbortController();
    writes.set(active, kind);
    pendingWrites.set(slotId, writes);
    try {
      return await withPersonalAccess(slotId, 'online', async () => {
        if (active.signal.aborted) throw new Error('forbidden');
        const result = await write(requirePlayable(slotId).session, active.signal);
        if (active.signal.aborted) throw new Error('forbidden');
        return result;
      });
    } finally {
      writes.delete(active);
      if (!writes.size && pendingWrites.get(slotId) === writes) pendingWrites.delete(slotId);
    }
  }

  async function changeFavorite(slotId: string | undefined, item: LibraryMovie | Pick<SourceMediaCard, 'id' | 'kind' | 'versionId'>, favorite: boolean) {
    const runtime = requirePlayable(slotId);
    const { slot, session } = runtime;
    if (!isPersonalMediaSlot(slot) || !session.setFavorite) throw new Error('forbidden');
    const grant = personalGrant(slot.slotId, 'online');
    const video = 'type' in item || item.kind === 'movie' || item.kind === 'episode';
    const targets = watchSync && video ? await watchTargets(slot, true) : [];
    await grant.verify();
    if (!grant.current()) throw new Error('forbidden');
    // Only cross-source video sync needs a resolved edition and provider IDs.
    const movie = 'type' in item ? item : targets.length ? await session.details?.(item.id, item.versionId) : undefined;
    if (!('type' in item) && targets.length) await grant.verify();
    if (!grant.current()) throw new Error('configuration-changed');
    await session.setFavorite(item.id, favorite);
    await grant.verify();
    if (!grant.current()) throw new Error('forbidden');
    if (movie && watchSync && targets.length) {
      const mutation = watchMutation(slot, item.id, movie.versionId, movie, movie.position, movie.played === true);
      await watchSync.recordFavorite({ ...mutation, favorite }, targets, { defer: true });
      flushWatchQueue();
    }
  }

  function liveSession(slotId: string, write = false) {
    const runtime = requirePlayable(slotId);
    if (!isPersonalMediaSlot(runtime.slot) || !runtime.slot.capabilities.includes('liveTvDvr')
      || (write && !runtime.slot.capabilities.includes('manageRecordings'))) throw new Error('forbidden');
    return runtime.session;
  }

  function programTimerAccess(session: SourceSession) {
    return !!(session.programDetails && session.recordingTimer && session.editRecordingTimer && session.cancelRecordingTimer);
  }

  async function resolveBroadcast(slotId: string, session: SourceSession, target: Pick<SourceMediaCard, 'id' | 'channelId' | 'broadcast'>, owner?: AbortSignal) {
    if (!session.programDetails) throw new Error('unsupported');
    const entry = await readLibraryPage(slotId, 'online', owner, signal => session.programDetails!(target.id, signal));
    const start = Date.parse(entry.startIso), end = Date.parse(entry.endIso);
    if (!(start < end) || !entry.channelId || entry.channel.id !== entry.channelId) throw new Error('response');
    if (entry.id !== target.id || target.channelId && entry.channelId !== target.channelId ||
        target.broadcast && (start !== Date.parse(target.broadcast.startIso) || end !== Date.parse(target.broadcast.endIso))) {
      throw new Error('broadcast-changed');
    }
    return entry;
  }

  function groupSession(slotId: string): GroupSession {
    const runtime = runtimes.get(slotId);
    if (!runtime || !isPersonalMediaSlot(runtime.slot) || !runtime.slot.capabilities.includes('syncPlay')
      || !hasGroupPlayback(runtime.session)) throw new Error('forbidden');
    return runtime.session;
  }

  function deviceSession(slotId: string, media: SourceDeviceMedia = 'video'): DeviceSession {
    const runtime = runtimes.get(slotId);
    if (!runtime || !isPersonalMediaSlot(runtime.slot) || !runtime.slot.capabilities.includes('devicePlayback')
      || (media !== 'video' && (media !== 'audio' || !runtime.slot.capabilities.includes('audioCasting')))
      || !hasDevicePlayback(runtime.session)) throw new Error('forbidden');
    return runtime.session;
  }

  function sendDeviceCommand(slotId: string, id: string, command: import('@mediamanager/plugin-sdk').SourceDeviceRequest, revision?: string) {
    const media = command.type === 'play' || command.type === 'enqueue' || command.type === 'preview' ? command.media : undefined;
    return withRevocableWrite(slotId, 'device', (_, signal) =>
      deviceSession(slotId, media).sendDeviceCommand(id, command, revision, signal));
  }

  // An announcement may already have reached the server when its grant is
  // revoked. Withdraw it on the same connection before disposing that session.
  function announceReceiver(slotId: string, owner: DeviceSession, enabled: boolean,
    controls?: import('@mediamanager/plugin-sdk').SourceReceiverControls, signal?: AbortSignal) {
    const previous = receivers.get(slotId)?.pending ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => {
      if (signal?.aborted) throw Error('forbidden');
      return owner.setPlaybackReceiver(enabled, controls, signal);
    });
    const entry = { owner, enabled, pending };
    receivers.set(slotId, entry);
    if (!enabled) {
      const clear = () => { if (receivers.get(slotId) === entry) receivers.delete(slotId); };
      void pending.then(clear, clear);
    }
    return pending;
  }

  function withdrawReceiver(slotId: string) {
    const entry = receivers.get(slotId);
    return entry?.enabled ? announceReceiver(slotId, entry.owner, false) : entry?.pending ?? Promise.resolve();
  }

  function requireAdmin(slotId: string) {
    const runtime = runtimes.get(slotId);
    if (closed || disconnecting.has(slotId) || !runtime || !visibleSlot(runtime.slot)
      || disabling.has(runtime.slot.pluginId) || retiring.has(runtime) ||
      !(runtime.slot.capabilities.includes('declarativeAccount') && runtime.session.loadAccountState ||
        runtime.slot.capabilities.includes('declarativeAdmin') && runtime.session.loadAdminState ||
        runtime.slot.capabilities.includes('declarativeItemAdmin') && runtime.session.loadItemAdminState)) {
      throw new Error('forbidden');
    }
    return runtime.session;
  }

  function revokeAdmin(slotId: string) {
    const active = adminSnapshots.get(slotId)?.running?.controller;
    adminAccess.delete(slotId);
    adminSnapshots.delete(slotId);
    // Drop the grant before notifying the source. It may settle immediately
    // or return a secret after an already committed action.
    active?.abort();
  }

  // An API key, a personal profile and an item-only editor have different
  // grants. Never let a narrower grant authorize an already open form.
  function adminGrant(slotId: string, session: SourceSession, account: boolean) {
    const runtime = runtimes.get(slotId)!;
    const slot = runtime.slot;
    const permission = account ? 'declarativeAccount'
      : slot.capabilities.includes('declarativeAdmin') && session.loadAdminState
        ? 'declarativeAdmin' : 'declarativeItemAdmin';
    const access = adminAccess.get(slotId) ?? Symbol();
    adminAccess.set(slotId, access);
    function check() {
      if (adminAccess.get(slotId) !== access || runtimes.get(slotId) !== runtime || requireAdmin(slotId) !== session
        || !sameConnection(runtime.slot, slot) || !runtime.slot.capabilities.includes(permission)) throw new Error('forbidden');
    }
    async function verify() {
      check();
      const saved = (await accountSnapshot()).get(slotId);
      check();
      if (!saved || !sameConnection(slot, saved) || !saved.capabilities.includes(permission)) {
        revokeAdmin(slotId);
        throw new Error('admin-session-changed');
      }
    }
    return { check, verify };
  }

  // Auxiliary reads may overlap a form load. Bind the input and the reply
  // to the same revision, even if a different window has replaced the login.
  async function adminRead<T>(slotId: string, revision: string, session: SourceSession, read: () => Promise<T>) {
    const grant = adminGrant(slotId, session, adminSnapshot(slotId, revision).account);
    if (mediaStore) await grant.verify();
    grant.check();
    adminSnapshot(slotId, revision);
    const result = await read();
    if (mediaStore) await grant.verify();
    grant.check();
    adminSnapshot(slotId, revision);
    return result;
  }

  // A source can own a single private editor. Serialize page reads with its
  // writes so a late load cannot replace a newer editor inside the plugin.
  // Never queue a second confirmed mutation against an old revision.
  async function adminOperation<T>(slotId: string, session: SourceSession, account: boolean, mode: 'load' | 'write',
    perform: (check: () => void) => Promise<T>): Promise<T> {
    const pending = adminPending.get(session);
    if (pending && mode === 'write') throw new Error('configuration-changed');
    const grant = adminGrant(slotId, session, account);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    adminPending.set(session, done);
    try {
      if (pending) await pending;
      if (mediaStore) await grant.verify();
      grant.check();
      try { return await perform(grant.check); }
      finally {
        if (mediaStore) await grant.verify();
        grant.check();
      }
    } finally {
      if (adminPending.get(session) === done) adminPending.delete(session);
      release();
    }
  }

  function musicSession(slotId: string) {
    const runtime = runtimes.get(slotId);
    if (!runtime || !isPersonalMediaSlot(runtime.slot)) throw new Error('forbidden');
    if (!runtime.slot.capabilities.includes('music')) throw new Error('unsupported');
    return runtime.session;
  }

  function queueReader() {
    // Capture before waiting for a previous save. A subsequent unlock cannot
    // authorize private titles from an operation submitted by the old view.
    const grants = new Map(Array.from(runtimes, ([id, runtime]) => [id, runtime.slot.capabilities.includes('music')
      ? personalGrant(id, 'online') : undefined] as const));
    return async (queue: unknown) => {
      const accounts = await accountSnapshot();
      const allowed = new Set<string>();
      for (const [id, grant] of grants) if (grant?.accepts(accounts)) allowed.add(id);
      return readMusicQueue(queue, id => allowed.has(id));
    };
  }

  async function storedQueue(): Promise<unknown> {
    const value = mediaStore ? await mediaStore.readMusicQueue() : await storageBackend.get('library.music_queue_v1');
    try { return value ? JSON.parse(value) : undefined; }
    catch { return undefined; }
  }

  async function writeQueue(queue: SavedMusicQueue) {
    const value = JSON.stringify(queue);
    if (mediaStore) await mediaStore.writeMusicQueue(value);
    else await storageBackend.set('library.music_queue_v1', value);
  }

  function changeStoredQueue(change: () => Promise<void>) {
    const saving = queueWrites.then(change);
    queueWrites = saving.catch(() => undefined);
    return saving;
  }

  function readerSession(slotId: string) {
    const runtime = runtimes.get(slotId);
    if (!runtime || !isPersonalMediaSlot(runtime.slot) || !runtime.slot.capabilities.includes('reader')) throw new Error('forbidden');
    return runtime.session;
  }

  async function browseSlotBooks(slotId: string, search: string, offset: number, owner?: AbortSignal) {
    const session = readerSession(slotId);
    if (!session.browseBooks) throw new Error('unsupported');
    const page = await readLibraryPage(slotId, 'online', owner, signal => session.browseBooks!(search, offset, signal));
    return { ...page, slotId };
  }

  // The slot and source session can both survive a PIN lock. Each open
  // owns its URL, pending writes and local recovery state until revoked.
  async function withBook<T>(slotId: string, readingId: string | undefined, item: string,
    action: (session: SourceSession, signal: AbortSignal, format: SourceBookManifest['format']) => Promise<T>) {
    const active = readingGrants.get(slotId);
    if (!active?.book || active.readingId !== readingId || active.book.id !== item) throw new Error('forbidden');
    const { format } = active.book, { signal } = active.controller;
    try {
      const value = await withPersonalAccess(slotId, 'online', () => {
        if (signal.aborted) throw new Error('forbidden');
        return action(readerSession(slotId), signal, format);
      });
      if (signal.aborted) throw new Error('forbidden');
      return value;
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'forbidden' && readingGrants.get(slotId) === active) revokeReader(slotId);
      throw reason;
    }
  }

  function publishAdminView(slotId: string, supplied: SourceAdminState, session: SourceSession, presentation?: 'form', account = false,
    queried = false, previous?: AdminPreview): AdminView {
    if (requireAdmin(slotId) !== session) throw new Error('forbidden');
    // The provider owns its opaque baseline. Only the form crosses into the
    // renderer, which must not hold a reference to the validation snapshot.
    const { baselineSnapshot, ...form } = supplied;
    const state = copyAdminData(form);
    if (!validateUiSchema(state.schema).valid) throw new Error('response');
    const revision = createId();
    const fields = state.schema.sections.flatMap(section => section.fields);
    const values = { ...Object.fromEntries(fields.filter(field => field.defaultValue !== undefined)
      .map(field => [field.id, field.defaultValue])), ...state.values };
    if (account && (state.document || fields.some(field => field.kind === 'sandbox-html-link' ||
      adminPathKind(field) && !field.options?.length))) throw new Error('response');
    const editableFields = (account ? session.saveAccountState : session.saveAdminState) ? fields.filter(field => isInputField(field) &&
      state.editableFields?.includes(field.id) && !state.asymmetricProtectedFields?.includes(field.id)).map(field => field.id) : [];
    const document = presentation === 'form' ? undefined : state.document;
    const live = state.live;
    if (live !== undefined && (account || state.document || !session.loadAdminState ||
        typeof live?.topic !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(live.topic) ||
        !Number.isInteger(live.refreshSeconds) || live.refreshSeconds < 5 || live.refreshSeconds > 300)) throw Error('response');
    const query = state.query;
    const readOnly = queried || query !== undefined || state.pages?.some(page => page.carryQuery);
    if (readOnly) {
      const inputs = state.schema.sections.find(group => group.id === query?.section);
      if (account || !session.loadAdminState || state.document || state.editableFields?.length || state.actionDraftKeys ||
          state.pages?.some(page => page.carryQuery && page.requiresHtml) ||
          query !== undefined && (!query || !inputs?.fields.length || query.section === query.results ||
            !state.schema.sections.some(group => group.id === query.results) ||
            [query.applyLabel, query.resetLabel].some(label => typeof label !== 'string' || !label.trim())) ||
          state.schema.sections.some(group => group.fields.some(field => field.attachment || (group === inputs
            ? !['text', 'number', 'switch', 'select', 'multiselect', 'record-list'].includes(field.kind)
            : field.kind !== 'status-card')))) throw Error('response');
    }
    const preview = bindPreview({ ...state, values, editableFields }, !readOnly && !live && !account && !state.document &&
      !state.actionDraftKeys && !!session.previewAdminState && !!session.loadAdminState &&
      !!runtimes.get(slotId)?.slot.capabilities.includes('declarativeAdmin'), previous);
    const staged = previewActive(preview);
    const canPerformActions = !staged && !readOnly && !!(account ? session.performAccountAction : session.performAdminAction);
    const actionDraftKeys = checkedActionDraftKeys(state, canPerformActions);
    const view = copyAdminData({ schema: state.schema, values: { ...values, ...preview?.saved }, editableFields, actionDraftKeys,
      ...(preview && { previewFields: state.previewFields, previewActive: staged }),
      asymmetricProtectedFields: state.asymmetricProtectedFields, pages: state.pages, document, revision,
      live: live && { topic: live.topic, refreshSeconds: live.refreshSeconds },
      ...(query && { query }), canBrowseDirectories: !readOnly && !account && !!directoryProvider(slotId, session), canPerformActions });
    if (readOnly) adminSnapshots.delete(slotId);
    else adminSnapshots.set(slotId, { revision, presentation, account, preview, state: { ...state, values, editableFields, document, baselineSnapshot }, directories: new AdminPathGrants() });
    return view;
  }

  function directoryProvider(slotId: string, session: SourceSession, files = false): SourceSession['browseAdminDirectory'] {
    if (session.browseAdminDirectory) return session.browseAdminDirectory.bind(session);
    const runtime = runtimes.get(slotId);
    if (runtime && session.listDirectory && pluginMap.get(runtime.slot.pluginId)?.manifest.sourceCapabilities?.includes('vfs')) {
      return async (_baseline, _field, parent) => (await session.listDirectory!(parent ?? '/'))
        .filter(entry => entry.kind === 'directory' || files && entry.kind === 'file')
        .map(entry => ({ value: entry.path, label: entry.name, ...entry.kind === 'file' && { kind: entry.kind } }));
    }
  }

  function fileProvider(slotId: string) {
    const { slot, session } = requirePlayable(slotId);
    if (!slot.capabilities.includes('vfs') || slot.slotId !== slotId ||
      !session.listDirectory || !session.selectVfsVideo) throw Error('forbidden');
    return { listDirectory: session.listDirectory.bind(session), selectVfsVideo: session.selectVfsVideo.bind(session) };
  }

  function adminSnapshot(slotId: string, revision: string) {
    const snapshot = adminSnapshots.get(slotId);
    if (!snapshot || snapshot.revision !== revision) throw new Error('configuration-changed');
    return snapshot;
  }

  function disconnectSlotInternal(slotId: string) {
    const existing = disconnecting.get(slotId);
    if (existing) return existing;
    const removal = disconnect(slotId).finally(() => disconnecting.delete(slotId));
    disconnecting.set(slotId, removal);
    return removal;
  }

  async function disconnect(slotId: string) {
    revokeAdmin(slotId);
    revokePersonalAccess(slotId);
    starting.get(slotId)?.controller.abort();
    for (const [id, pending] of reauthenticating) if (pending.target.slotId === slotId) {
      starting.get(id)?.controller.abort();
      pendingDeviceSignIns.get(id)?.controller.abort();
    }
    const runtime = runtimes.get(slotId) ?? locked.get(slotId);
    // Allow a late tuner allocation to be returned before destroying the provider.
    const deadline = runtime?.session.dispose && setTimeout(() => { void runtime.session.dispose?.(); }, 20_000);
    try {
      await stopPlayback(slotId);
      await drainNegotiations(slotId);
      await mediaStore?.deleteConnectionSlot(slotId);
      removeRuntime(slotId);
      await Promise.all([runtime && (async () => {
        try { await runtime.session.signOut(); } catch { /* The disconnected server may be offline. */ }
        finally { await runtime.session.dispose?.(); await clearConnectionStorage(runtime.slot.pluginId, slotId); }
      })(), changeStoredQueue(async () => {
        const saved = readMusicQueue(await storedQueue(), () => true);
        if (saved.entries.some(entry => entry.slotId === slotId)) await writeQueue(readMusicQueue(saved, id => id !== slotId));
      })]);
    } finally { clearTimeout(deadline); }
  }

  async function stopPlayback(slotId?: string) {
    const withdrawals = slotId ? [withdrawReceiver(slotId)] : Array.from(receivers.keys(), withdrawReceiver);
    await Promise.allSettled([...withdrawals, ...Array.from(playbackSessions, ([id, binding]) => !slotId || binding.slotId === slotId
      ? hub.update(id, 'stop', binding.position, binding.paused, binding.tracks) : undefined)]);
  }

  async function drainNegotiations(slotId: string) {
    await Promise.allSettled(Array.from(negotiating, ([pending, attempt]) => attempt.slotId === slotId ? pending : undefined));
  }

  function retire(runtime: SlotRuntime, keepReview = false) {
    const pending = retiring.get(runtime);
    if (pending) return pending;
    const id = runtime.slot.slotId;
    catalogRevision++;
    runtime.grantEpoch = (runtime.grantEpoch ?? 0) + 1;
    revokeAdmin(id);
    revokePersonalAccess(id, keepReview);
    // Let late allocations return their tuner or session with the old credentials
    // before promoting a new login or tearing down the provider.
    const drained = Promise.allSettled([stopPlayback(id), drainNegotiations(id), pauseTransfers(runtime)]).then(() => {});
    retiring.set(runtime, drained);
    return drained;
  }

  // Only the source can interpret its account policy. Never exchange active
  // playback, a private editor or an unlocked profile for an unrelated notice.
  async function reviewAccess(runtime: SlotRuntime, controller: AbortController): Promise<boolean> {
    const { slotId, pluginId, address, deviceId } = runtime.slot;
    const plugin = pluginMap.get(pluginId);
    if (!plugin?.restore || !runtime.session.reviewAccess || runtime.session.accountKind !== 'user') return false;
    const current = () => !controller.signal.aborted && !closed && runtimes.get(slotId) === runtime &&
      !disconnecting.has(slotId) && !disabling.has(pluginId) && visibleSlot(runtime.slot);
    if (!current() || retiring.has(runtime)) return false;
    let next: SourceSession | undefined;
    let slot: ConnectionSlot | undefined;
    let failure: AccessFailure | undefined;
    let draining: Promise<void> | undefined;
    let withdrawn = false;
    const withdraw = () => {
      if (withdrawn) return;
      withdrawn = true;
      for (const listener of catalogListeners) {
        try { listener(slotId); } catch { /* A closed view cannot block retirement. */ }
      }
    };
    try {
      try {
        const review = await runtime.session.reviewAccess(controller.signal);
        if (!current() || typeof review?.reload !== 'boolean') return false;
        if (!review.reload) {
          if (typeof review.username !== 'string' || !review.username.trim() || review.username === runtime.slot.username) return false;
          const renamed = { ...runtime.slot, username: review.username };
          if (mediaStore && !await mediaStore.confirmConnection(renamed, true)) return false;
          if (!current()) return false;
          runtime.slot = { ...runtime.slot, username: renamed.username };
          return true;
        }
        // Stop decoders and revoke command authority synchronously. A slow
        // restore or a late tuner release cannot prolong the old grant.
        draining = retire(runtime, true);
        if (review.catalogChanged) withdraw();
        next = await plugin.restore(contextFor(pluginId, slotId, deviceId, address, runtime.slot, controller));
        if (!current()) return false;
        if (next.catalogScope !== runtime.session.catalogScope) withdraw();
        slot = restoredSlot(runtime.slot, plugin, next);
        if (next.accountKind !== 'user' || next.address !== address || !slot) throw Error('identity-mismatch');
        if (slot.capabilities.includes('profileLock') && !protectedSlots.has(slotId) &&
          await next.profileLockEnabled!().catch(() => true)) {
          if (current()) { withdraw(); await suspendProfile(runtime); }
          return true;
        }
      } catch (reason) {
        failure = accessFailure(reason);
        if (!current() || !draining && !failure) return false;
        // Keep the saved slot for reauthentication. Do not send a logout
        // with credentials that may belong to another window or server.
        slot = undefined;
      }
      if (!current()) return false;
      draining ??= retire(runtime, true);
      if (!slot) withdraw();
      await draining;
      if (!current()) return false;
      if (next && slot && (!mediaStore || await mediaStore.confirmConnection(slot, true).catch(() => false))) {
        if (!current()) return false;
        runtimes.set(slotId, { slot: grantSlot(runtime.slot, slot), session: next });
        next = undefined;
      } else if (current()) {
        withdraw();
        removeRuntime(slotId, true);
        if (failure) accessFailures.set(slotId, failure);
      } else return false;
      try { await runtime.session.dispose?.(); } catch { /* The old session has already been retired. */ }
      return true;
    } finally {
      if (draining && retiring.get(runtime) === draining) retiring.delete(runtime);
      await next?.dispose?.();
    }
  }

  function refreshAccess(slotId: string): Promise<boolean> {
    const active = accessReviews.get(slotId);
    if (active && !active.controller.signal.aborted) {
      active.repeat = true;
      return active.done;
    }
    const runtime = runtimes.get(slotId);
    if (!runtime?.session.reviewAccess) return Promise.resolve(false);
    const state = { controller: new AbortController(), repeat: false, done: Promise.resolve(false) };
    accessReviews.set(slotId, state);
    state.done = Promise.resolve().then(async () => {
      let changed = false;
      do {
        state.repeat = false;
        const current = runtimes.get(slotId);
        if (!current || state.controller.signal.aborted) break;
        changed = await reviewAccess(current, state.controller) || changed;
      } while (state.repeat);
      return changed;
    }).finally(() => { if (accessReviews.get(slotId) === state) accessReviews.delete(slotId); });
    return state.done;
  }

  function sidecarsBelongToStream(stream: SourcePreparedStream) {
    if (!stream.externalAudio?.length) return true;
    try {
      const { origin } = new URL(stream.url);
      return stream.externalAudio.every(file => {
        const url = new URL(file.url);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin
          && !url.username && !url.password && !url.hash;
      });
    } catch { return false; }
  }

  function validVideoRepresentations(stream: SourcePreparedStream) {
    if (stream.separateVideo === undefined) return true;
    if (stream.protectedContent || stream.isLive || stream.isHls || stream.playMethod !== 'DirectPlay'
      || stream.externalAudio?.length || stream.matroskaWindows || !stream.hasAudio || !stream.audioTracks.length
      || !stream.separateVideo.length || stream.separateVideo.length > 256) return false;
    const variants = new Set<string>();
    try {
      const audio = new URL(stream.url);
      if (!['https:', 'http:'].includes(audio.protocol) || audio.username || audio.password || audio.hash) return false;
      for (const { qualityId, url, extension } of stream.separateVideo) {
        const video = new URL(url);
        if (!qualityId || variants.has(qualityId) || !/^[a-z0-9]{1,10}$/i.test(extension)
          || !['https:', 'http:'].includes(video.protocol) || video.username || video.password || video.hash
          || video.href === audio.href || (video.origin !== audio.origin && video.protocol !== 'https:')
          || stream.qualities.filter(q => q.id === qualityId && q.deliveryKind === 'preencoded').length !== 1) return false;
        variants.add(qualityId);
      }
    } catch { return false; }
    return variants.has(stream.selectedQualityId);
  }

  function publishedStream(stream: SourcePreparedStream, id: string, slotId: string, renewable: boolean): LibraryStream {
    const pluginId = runtimes.get(slotId)?.slot.pluginId;
    const output: LibraryStream = { ...stream, id, slotId, renewable, sourcePluginId: pluginId,
      accessSignal: playbackSessions.get(id)?.access?.signal };
    // A provider cannot turn arbitrary output fields into decoder options.
    delete output.mediaReferrer;
    delete output.preferredTier;
    const manifest = pluginId && pluginMap.get(pluginId)?.manifest;
    if (manifest && manifest.mediaReferrer && manifest.networkOrigins?.includes(manifest.mediaReferrer)
      && manifest.requiredHostCapabilities?.includes('rawHttpHeaders')) output.mediaReferrer = manifest.mediaReferrer;
    return output;
  }

  function usableWindowRoute(session: SourceSession, stream: SourcePreparedStream, approved = true): SourcePreparedStream {
    // The decoder rechecks each delegated read, including the first one.
    // The source's ordinary stream URL has independent authorization.
    return stream.matroskaWindows?.expiresAtMs !== undefined && (!approved || typeof session.renewMatroskaWindows !== 'function')
      ? { ...stream, matroskaWindows: undefined } : stream;
  }

  function sameRangeContract(previous: SourcePreparedStream, next: SourcePreparedStream, ticket: PlaybackBinding['windowTicket']) {
    const before = ticket?.active ?? previous.matroskaWindows, after = next.matroskaWindows;
    if (before?.windowParameter !== after?.windowParameter || before?.tracksParameter !== after?.tracksParameter
      || before?.layoutParameter !== after?.layoutParameter || before?.windowRedirect !== after?.windowRedirect
      || !!before?.expiresAtMs !== !!after?.expiresAtMs) return false;
    if (before?.expiresAtMs !== undefined && !validMatroskaWindows(after, before)) return false;
    const fields = previous.rangeHeaders, renewed = next.rangeHeaders;
    if (!fields || !renewed) return fields === renewed;
    const names = Object.keys(fields) as (keyof typeof fields)[];
    return names.length === Object.keys(renewed).length
      && names.every(key => fields[key]?.toLowerCase() === renewed[key]?.toLowerCase());
  }

  function currentStream(stream: SourcePreparedStream) {
    if (stream.matroskaWindows !== undefined && !validMatroskaWindows(stream.matroskaWindows)) return false;
    if (stream.matroskaWindows?.expiresAtMs !== undefined && stream.matroskaWindows.expiresAtMs <= Date.now()) return false;
    if ((stream.matroskaWindows !== undefined || stream.rangeHeaders !== undefined) && !validMediaRangeHeaders(stream.rangeHeaders)) return false;
    if (stream.timelineStartMs !== undefined && !playbackMilliseconds(stream.timelineStartMs)) return false;
    if (stream.segments !== undefined && (!Array.isArray(stream.segments) || !stream.segments.every(segment =>
      segment && ['intro', 'outro', 'preview', 'commercial', 'recap'].includes(segment.kind)
      && Number.isFinite(segment.start) && segment.start >= 0 && Number.isFinite(segment.end) && segment.end > segment.start
      && (segment.label === undefined || typeof segment.label === 'string')
      && (segment.inferredEnd === undefined || typeof segment.inferredEnd === 'boolean')))) return false;
    const choices = stream.segmentSettings;
    if (choices !== undefined && (!choices || typeof choices !== 'object' || Array.isArray(choices)
      || !Object.values(choices).every(value => value === undefined || ['ask', 'never', 'automatic'].includes(value)))) return false;
    if (!sidecarsBelongToStream(stream) || !validVideoRepresentations(stream) || !validDecoderTracks(stream)) return false;
    if (stream.expiresAtMs === undefined) return true;
    if (!stream.id || !Number.isSafeInteger(stream.expiresAtMs) || stream.expiresAtMs <= Date.now()) return false;
    try {
      return [stream.url, stream.fallbackUrl].every(address => {
        if (address === undefined) return true;
        const url = new URL(address);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
      }) && !!stream.url;
    } catch { return false; }
  }

  function preparePlayback(slotId: string, session: SourceSession, position: number,
    prepare: (tier?: SourcePrepareOptions['preferredTier']) => Promise<SourcePreparedStream>, options: {
      tier?: 'Music' | 'Video';
      preferredTier?: SourcePrepareOptions['preferredTier'];
      qualityId?: string;
      music?: boolean;
      musicEdition?: string;
      signal?: AbortSignal;
      tuner?: AbortController;
      watchFor?: (stream: SourcePreparedStream) => PlaybackBinding['watch'];
    } = {}) {
    if (session.playbackAllowed === false) throw new Error('forbidden');
    const runtime = runtimes.get(slotId);
    const grant = personalGrant(slotId, 'online');
    if (!runtime || runtime.session !== session || !grant.current()) throw new Error('closed');
    const proxySelection = runtime.proxySelection;
    const pending = (async () => {
      const { qualityId } = options;
      if (qualityId !== undefined && (typeof qualityId !== 'string' || !qualityId.trim())) throw Error('request');
      const tier = qualityId === undefined ? options.preferredTier ?? (options.tier ? await preferredTier(options.tier) : undefined) : undefined;
      await grant.verify();
      if (!grant.current()) throw new Error('forbidden');
      options.signal?.throwIfAborted();
      if (options.tuner?.signal.aborted) throw new Error('request');
      const prepared = await prepare(tier);
      const authorized = await grant.verify().then(() => true, () => false);
      if (typeof prepared?.id !== 'string' || !prepared.id.trim()) throw new Error('response');
      // A settings change can retire delegation while the source is negotiating.
      const stream = usableWindowRoute(session, prepared, proxySelection === runtime.proxySelection && proxySelection?.approved !== false);
      // Check the ID after the final await. A late allocation must never stop a
      // newer occurrence with the same provider ID on this account.
      const collision = Array.from(playbackSessions.values()).some(binding =>
        binding.slotId === slotId && binding.sourceSessionId === stream.id);
      if (collision || runtime.releasingPlayback?.has(stream.id)) throw new Error('response');
      const mismatch = options.musicEdition && stream.mediaSourceId !== options.musicEdition
        || qualityId !== undefined && (stream.selectedQualityId !== qualityId || !Array.isArray(stream.qualities)
          || stream.qualities.filter(option => option?.id === qualityId).length !== 1);
      if (options.signal?.aborted || options.tuner?.signal.aborted || !authorized || !grant.current() || !currentStream(stream) || mismatch) {
        if (disabling.has(runtime.slot.pluginId) && runtimes.get(slotId) === runtime) {
          // The disable transaction owns stop/retry. Keep only the report target,
          // without publishing an address or recording a watch mutation.
          playbackSessions.set(createId(), { slotId, sourceSessionId: stream.id, position, paused: true });
        } else if (session.update) {
          // A second preparation may complete while this stop is in flight.
          const releasing = runtime.releasingPlayback ??= new Set<string>();
          releasing.add(stream.id);
          try { await session.update(stream.id, 'stop', position, true); }
          finally { releasing.delete(stream.id); }
        }
        options.signal?.throwIfAborted();
        throw new Error(mismatch ? 'response' : 'request');
      }
      // The server's playback ID may be identical on two accounts.
      const id = createId();
      // The decoder may start on a different split-video representation than
      // the provider's default. Check renewal against the provider's choice,
      // then publish the same decoder choice even if the variants reordered.
      const selected = options.music ? stream : preferredSeparateVideo(stream, tier);
      const lease = stream.expiresAtMs !== undefined && session.refreshStream
        ? { stream, selectedQualityId: selected.selectedQualityId, preferredTier: options.music ? undefined : tier } : undefined;
      playbackSessions.set(id, { slotId, sourceSessionId: stream.id, position, paused: true, watch: options.watchFor?.(stream), lease,
        liveInput: stream.isLive && !stream.protectedContent && !!session.liveMedia,
        subtitles: options.watchFor && !stream.isLive && !stream.protectedContent ? subtitleCatalog(stream) : undefined,
        access: new AbortController(), expiresAtMs: stream.expiresAtMs,
        windowTicket: stream.matroskaWindows?.expiresAtMs
          ? { initialEndpoint: stream.matroskaWindows.endpoint, active: { ...stream.matroskaWindows } } : undefined });
      const published = publishedStream(selected, id, slotId, !!lease);
      return !options.music && tier ? { ...published, preferredTier: tier } : published;
    })();
    negotiating.set(pending, { slotId, tuner: options.tuner });
    return pending.finally(() => negotiating.delete(pending));
  }

  async function clearConnectionStorage(pluginId: string, slotId: string) {
    reauthenticating.delete(slotId);
    if (mediaStore) return mediaStore.clearPluginStorage(pluginId, slotId);
    const storage = createScopedStorage(storageBackend, pluginId, slotId);
    await Promise.all((await storage.listKeys()).map(key => storage.delete(key)));
  }

  async function registerConnection(plugin: SourcePlugin, input: ConnectSlotRequest, slotId: string,
    session: SourceSession, signal?: AbortSignal): Promise<ConnectionSlot> {
    let transferred = false;
    let replaced: SlotRuntime | undefined;
    try {
      if (signal?.aborted) throw new Error('device-sign-in-cancelled');
      const slot = createConnectionSlot({
        slotId,
        pluginId: plugin.manifest.id,
        serverId: session.serverId,
        ...connectionName(input.detectedName || session.serverName || plugin.manifest.name, input.serverName),
        address: session.address,
        userId: session.userId,
        username: session.username,
        deviceId: input.deviceId,
        capabilities: sessionCapabilities(plugin, session),
        playable: session.playable,
        ...session.playbackAllowed === false && { playbackAllowed: false },
        accountKind: session.accountKind,
        isApiKeyAdmin: session.isApiKeyAdmin,
      });
      const renewal = reauthenticating.get(slotId);
      if (input.reauthenticateSlotId) {
        if (!renewal || renewal.target.slotId !== input.reauthenticateSlotId) throw new Error('unavailable');
        const { target } = renewal;
        const changeMirror = target.address !== slot.address && !target.playable && !target.isApiKeyAdmin && !target.userId
          && runtimes.get(target.slotId)?.session.accountKind === 'anonymous' && session.accountKind === 'anonymous'
          && pluginInfos().some(item => item.id === target.pluginId && item.directDiscovery);
        if (target.serverId !== slot.serverId || target.userId !== slot.userId || (!changeMirror && target.address !== slot.address)
          || target.playable !== slot.playable || target.isApiKeyAdmin !== slot.isApiKeyAdmin) throw new Error('identity-mismatch');
        if (target.capabilities.includes('profileLock') && !slot.capabilities.includes('profileLock')) throw new Error('unavailable');
        const savedLock = slot.capabilities.includes('profileLock') && await renewal.savedLock(session);
        const requiresPassword = savedLock || protectedSlots.has(target.slotId);
        if (requiresPassword && (pendingDeviceSignIns.has(slotId) || !hasPassword(plugin, input))) throw new Error('unauthorized');
        const old = runtimes.get(target.slotId) ?? locked.get(target.slotId);
        const relocked = () => (requiresPassword || protectedSlots.has(target.slotId)) && renewal.revision !== lockRevision;
        if (old) {
          replaced = old;
          await retire(old);
        }
        if (closed || signal?.aborted || disconnecting.has(target.slotId) || relocked()
          || (runtimes.get(target.slotId) ?? locked.get(target.slotId)) !== old) throw new Error('unavailable');
        const refreshed = { ...grantSlot(target, slot), address: slot.address, loginRevision: (target.loginRevision ?? 0) + 1,
          ...savedConnectionName(target, session) };
        await renewal.promote(refreshed);
        accessFailures.delete(target.slotId);
        reauthenticating.delete(slotId);
        revokeAdmin(target.slotId);
        revokePersonalAccess(target.slotId);
        if (closed || signal?.aborted || disconnecting.has(target.slotId)) {
          // The saved account already owns these credentials. Only release the local handle.
          transferred = true;
          await session.dispose?.();
          throw new Error('unavailable');
        }
        transferred = true;
        if (savedLock) protectedSlots.add(target.slotId);
        if (relocked()) {
          // A switch or background lock during the credential write takes
          // precedence over password recovery, just as it does for PINs.
          removeRuntime(target.slotId, true);
          protectedSlots.add(target.slotId);
          locked.set(target.slotId, { slot: refreshed, session });
        } else {
          locked.delete(target.slotId);
          revokePersonalAccess(target.slotId);
          runtimes.set(target.slotId, { slot: refreshed, session });
          if (!priorityOrder.includes(target.slotId)) priorityOrder.push(target.slotId);
          activeSlotId ??= target.slotId;
        }
        try { await old?.session.dispose?.(); } catch { /* The replacement already owns the verified scope. */ }
        if (runtimes.get(target.slotId)?.session !== session) throw new Error('unavailable');
        flushWatchQueue();
        return refreshed;
      }
      await mediaStore?.upsertConnectionSlot(slot);
      if (signal?.aborted) {
        await mediaStore?.deleteConnectionSlot(slotId);
        throw new Error('device-sign-in-cancelled');
      }
      runtimes.set(slotId, { slot, session });
      priorityOrder.push(slotId);
      if (!activeSlotId || !runtimes.get(activeSlotId)?.slot.playable) activeSlotId = slotId;
      flushWatchQueue();
      return slot;
    } catch (error) {
      if (transferred) throw error;
      await session.signOut().catch(() => undefined);
      await session.dispose?.();
      throw error;
    } finally {
      if (replaced) retiring.delete(replaced);
    }
  }

  async function cancelDeviceSignIn(id: string) {
    const pending = pendingDeviceSignIns.get(id);
    if (!pending) return;
    pendingDeviceSignIns.delete(id);
    pending.controller.abort();
    try { await pending.challenge.dispose?.(); }
    finally {
      await pending.polling?.catch(() => undefined);
      await clearConnectionStorage(pending.plugin.manifest.id, id);
    }
  }

  async function cancelSourceRequests(pluginId: string) {
    for (const start of starting.values()) if (start.pluginId === pluginId) start.controller.abort();
    await Promise.all([assistance.cancelAll(pluginId), ...Array.from(pendingDeviceSignIns, ([id, pending]) =>
      pending.plugin.manifest.id === pluginId ? cancelDeviceSignIn(id) : undefined)]);
  }

  async function qualityDefaults(): Promise<QualityDefaults> {
    const raw = mediaStore ? await mediaStore.readQualityDefaults() : await storageBackend.get('library.quality_defaults_v1');
    return raw ? parseQualityDefaults(JSON.parse(raw)) : { ...defaultQualitySettings };
  }
  async function preferredTier(media: 'Music' | 'Video') {
    // Unavailable storage must not block opening a manually selected source.
    const defaults = await qualityDefaults().catch(() => defaultQualitySettings);
    return playbackTier(defaults, media, options.qualityNetwork);
  }
  function layoutCache(slotId: string, television: boolean, merged: boolean) {
    const { slot } = requirePlayable(slotId);
    const storage = mediaStore?.scopedPluginStorage(slot.pluginId, slotId, true, slot.loginRevision ?? 0)
      ?? createScopedStorage(storageBackend, slot.pluginId, slotId);
    return { storage, key: 'layout.' + (television ? 'tv' : 'standard') + (merged ? '.all' : '.single'),
      account: JSON.stringify([slot.serverId, slot.userId, slot.capabilities]) };
  }
  function bookStore(item: string, slotId?: string) {
    if (!item || item.length > 512 || slotId === undefined && !/^[0-9a-f]{64}$/.test(item)) throw Error('Invalid book');
    const account = slotId === undefined ? undefined : requirePlayable(slotId).slot;
    const plugin = account?.pluginId ?? 'local-reader';
    const store = mediaStore?.scopedPluginStorage(plugin, slotId ?? 'files', slotId !== undefined, account?.loginRevision ?? 0)
      ?? createScopedStorage(storageBackend, plugin, slotId ?? 'files');
    const key = 'reader:' + encodeURIComponent(account ? JSON.stringify([account.serverId, account.userId, item]) : item);
    return bookPreferences(store, key, slotId !== undefined);
  }
  type DiscoveryLookup = Pick<MergedCatalogEntry, 'domain' | 'title' | 'providerIds'> &
    Partial<Pick<MergedCatalogEntry, 'playableSources' | 'unavailableSources'>>;

  async function matchCatalog(runtime: SlotRuntime, { domain, title }: DiscoveryLookup, ids: ProviderIds,
    access: ReturnType<typeof catalogAccess>) {
    const matches: (CatalogCandidate & { providerIds: ProviderIds })[] = [], seen = new Set<string>();
    const cachedAt = Date.now(), { slotId } = runtime.slot;
    const { session } = runtime;
    const lookup = session.matchCatalog;
    if (!lookup && !(domain === 'movie' ? session.browseMovies : session.browseSeries)) return [];
    if (!lookup && !title.trim()) throw new Error('response');
    let offset = 0;
    let total: number | undefined;
    for (;;) {
      access.check();
      // A title query can return unrelated namesakes, hidden cards or several
      // editions on different pages. Do not publish a partial lookup.
      const page = lookup ? await lookup.call(session, domain, { ...ids }, offset, access.signal)
        : domain === 'movie' ? await session.browseMovies?.(title, offset, false, undefined, undefined, access.signal)
        : await session.browseSeries?.(title, offset, undefined, undefined, access.signal);
      await access.verify();
      if (!page) throw new Error('response');
      checkCatalogPage(page, offset);
      // Do not mix pages from different library snapshots. A title lookup
      // may hide inaccessible rows, so its count belongs to the source cursor.
      if (total !== undefined && page.total !== total) throw new Error('response');
      total = page.total;
      if (total !== undefined && (total < offset + page.entries.length ||
        (lookup && page.next === null && offset + page.entries.length !== total))) throw new Error('response');
      for (const row of page.entries) {
        if (seen.has(row.id)) throw new Error('response');
        seen.add(row.id);
        if (!catalogIdentity(row, domain)) {
          if (lookup) throw new Error('response');
          continue;
        }
        const providerIds = normalizeProviderIds(row.providerIds);
        if (!providerIdsCompatible(ids, providerIds)) {
          if (lookup) throw new Error('response');
          continue;
        }
        matches.push({ slotId, itemId: row.id, title: row.title, domain, playable: true, providerIds,
          ...(domain === 'series' && { episodeOrder: catalogOrder(row.episodeOrder) }) });
      }
      if (page.next === null) break;
      // Only exact ID lookups promise contiguous results. A browsing plugin
      // advances over omitted rows using its own absolute source offset.
      if (lookup && (!page.entries.length || page.next !== matches.length)) throw new Error('response');
      offset = page.next;
    }
    // A failed later page must not turn an incomplete result into a cache hit on retry.
    if (mediaStore && matches.length) {
      access.check();
      const entries = matches.map(({ itemId, title, providerIds, episodeOrder }, index) =>
        ({ itemId, title, providerIds, episodeOrder, catalogScope: runtime.session.catalogScope,
          ...matches.length > 1 && { lookupPosition: index } }));
      await mediaStore.rememberCatalog(slotId, domain, entries, cachedAt, 15 * 60_000, runtime.slot);
      access.check();
    }
    return matches;
  }
  // A retry is scoped to the accounts that failed. Preserve the positive
  // matches and the external identifiers that ruled out conflicting editions.
  async function lookupSources(entry: DiscoveryLookup, owner?: AbortSignal) {
    owner?.throwIfAborted();
    const known = entry.playableSources ?? [];
    const retry = entry.unavailableSources?.length ? new Set(entry.unavailableSources.map(row => row.slotId)) : undefined;
    const unavailable: NonNullable<MergedCatalogEntry['unavailableSources']> = [];
    const playableRuntimes = priorityOrder
      .filter(id => !retry || retry.has(id) || known.some(row => row.slotId === id))
      .map(id => runtimes.get(id))
      .filter((rt): rt is SlotRuntime => Boolean(rt && isPersonalMediaSlot(rt.slot) && rt.session.playbackAllowed !== false && !isDirectoryOnly(rt.slot)));
    const ids = normalizeProviderIds(entry.providerIds);
    if (!playableRuntimes.length || !Object.keys(ids).length) return { matches: [], unavailable, ids };
    const access = catalogAccess(playableRuntimes, owner);
    await access.verify();
    const cached = playableRuntimes.every(rt => known.some(source => source.slotId === rt.slot.slotId)) ? []
      : await mediaStore?.findCatalog(entry.domain, ids, Date.now(), Object.fromEntries(
        playableRuntimes.map(rt => [rt.slot.slotId, rt.session.catalogScope ?? null]))) ?? [];
    access.check();

    const seed: CatalogCandidate = {
      slotId: '__seed__',
      itemId: '__seed__',
      domain: entry.domain,
      playable: false,
      title: entry.title,
      providerIds: ids,
    };
    const candidates: CatalogCandidate[] = [seed];
    const settled = await access.run(() => Promise.allSettled(playableRuntimes.map(async rt => {
      const present = known.filter(source => source.slotId === rt.slot.slotId);
      if (present.some(source => source.pluginId !== rt.slot.pluginId || source.catalogScope !== rt.session.catalogScope
        || !source.playable || source.restricted)) throw new Error('configuration-changed');
      if (present.length) return present.map((source): CatalogCandidate => ({
        slotId: source.slotId, itemId: source.itemId, title: source.title ?? entry.title,
        domain: entry.domain, playable: true, providerIds: ids, episodeOrder: source.episodeOrder,
      }));
      const hits = cached.filter(row => row.slotId === rt.slot.slotId && providerIdsCompatible(ids, row.providerIds));
      if (hits.length) return hits.map((row): CatalogCandidate => ({ ...row, domain: entry.domain, playable: true }));
      return matchCatalog(rt, entry, ids, access);
    })));
    await access.verify();
    access.check();
    for (const [index, outcome] of settled.entries()) {
      const runtime = playableRuntimes[index]!;
      if (outcome.status === 'fulfilled') candidates.push(...outcome.value);
      else unavailable.push({ slotId: runtime.slot.slotId, label: slotLabel(runtime.slot) });
    }

    const { groups } = mergeCatalogEntries(candidates);
    const matched = groups.find(group => group.sources.some(src => src.slotId === '__seed__'));
    if (!matched) return { matches: [], unavailable, ids };
    const resolved = resolveDetailTarget(matched, priorityOrder);
    const matches = resolved.playableAlternatives.map(source => {
      const rt = runtimes.get(source.slotId);
      return {
        slotId: source.slotId,
        ...rt?.session.catalogScope !== undefined && { catalogScope: rt.session.catalogScope },
        pluginId: rt?.slot.pluginId ?? '',
        serverName: rt?.slot.serverName ?? source.slotId,
        username: rt?.slot.username,
        title: source.title,
        ...source.episodeOrder && { episodeOrder: catalogOrder(source.episodeOrder) },
        itemId: source.itemId,
        playable: true,
      };
    });
    return { matches, unavailable, ids: matched.providerIds };
  }

  const hub = {
    ...assistance.host,
    ...searchGroupStore(() => mediaStore?.scopedPluginStorage('client-search', 'groups') ?? createScopedStorage(storageBackend, 'client-search', 'groups'), orderedSlots),
    localBookState(item: string, format: SourceBookManifest['format']) {
      return bookStore(item).read(format);
    },
    saveLocalBook(item: string, progress: SourceBookProgressInput) {
      return bookStore(item).write(progress);
    },
    setReadingDirection(item: string, value: ReadingDirection | undefined, slotId?: string, readingId?: string) {
      if (slotId === undefined) return bookStore(item).direction(value);
      return withBook(slotId, readingId, item, () => bookStore(item, slotId).direction(value));
    },
    async readPreference(name: PreferenceName) {
      checkPreference(name);
      const value = mediaStore ? await mediaStore.readPreference(name) : await storageBackend.get('library.' + name);
      checkPreference(name, value);
      return value ?? null;
    },
    async writePreference(name: PreferenceName, value: string | null) {
      checkPreference(name, value);
      if (name === 'preferred_slot' && value !== null && !orderedSlots().some(slot => slot.slotId === value && isPersonalMediaSlot(slot))) throw new Error('unavailable');
      if (mediaStore) await mediaStore.writePreference(name, value);
      else if (value === null) await storageBackend.delete('library.' + name);
      else await storageBackend.set('library.' + name, value);
      if (name === 'metadata_locale' || name === 'ui_locale' || name === 'collator_locale') {
        await refreshCatalogLocales();
      }
    },
    qualityDefaults,
    async testTransfer(slotId: string, id: string) {
      const { slot, session } = requirePlayable(slotId);
      if (!slot.capabilities.includes('transferTest') || !session.sampleTransfer) throw Error('forbidden');
      if (typeof id !== 'string' || !id || id.length > 128 || transferTests.has(slotId)) throw Error('request');
      const controller = new AbortController();
      const { signal } = controller;
      transferTests.set(slotId, { id, controller });
      const deadline = setTimeout(() => controller.abort(), 15000);
      try {
        return await Promise.race([
          new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })),
          withPersonalAccess(slotId, 'online', () => measureTransfer((bytes, active) =>
            session.sampleTransfer!(bytes, active), signal)),
        ]);
      } finally {
        clearTimeout(deadline);
        if (transferTests.get(slotId)?.controller === controller) transferTests.delete(slotId);
      }
    },
    async cancelTransferTest(slotId: string, id: string) {
      const active = transferTests.get(slotId);
      if (active && active.id === id) active.controller.abort();
    },
    async setQualityDefaults(input: QualityDefaults) {
      const defaults = parseQualityDefaults(input);
      const encoded = JSON.stringify(defaults);
      if (mediaStore) await mediaStore.writeQualityDefaults(encoded);
      else await storageBackend.set('library.quality_defaults_v1', encoded);
      return defaults;
    },
    async homeStructure(slotId: string, television: boolean, merged: boolean): Promise<SourceHomeView[]> {
      const { storage, key, account } = layoutCache(slotId, television, merged);
      const value = JSON.parse(await storage.get(key) ?? 'null');
      const shapes: readonly SourceHomeView[] = ['spotlight', 'tiles', 'buttons', 'landscape-cards', 'poster-cards',
        'square-cards', 'list', 'text', 'content', 'notice'];
      return value?.account === account && Array.isArray(value.views) &&
        value.views.every((type: SourceHomeView) => shapes.includes(type)) ? value.views : [];
    },
    async saveLibraryOrders(slotId: string, orders: LibraryOrders) {
      const { storage } = layoutCache(slotId, false, false);
      await storage.set('library.orders', JSON.stringify(libraryOrders(orders)));
    },
    async presentation(slotId: string, options: SourcePresentationRequest, merged = false, owner?: AbortSignal): Promise<OrderedPresentation> {
      owner?.throwIfAborted();
      const session = requirePlayable(slotId).session;
      if (!session.presentation || !session.fetchPage) throw new Error('unsupported');
      const { storage, key, account } = layoutCache(slotId, options.television, merged);
      return readLibraryPage(slotId, 'online', owner, async signal => {
        const [model, orders] = await Promise.all([session.presentation!(options, signal),
          storage.get('library.orders').then(raw => libraryOrders(JSON.parse(raw ?? '{}'))).catch(() => ({}))]);
        signal.throwIfAborted();
        if (requirePlayable(slotId).session !== session) throw new Error('configuration-changed');
        // The persisted layout is geometry only. Names, titles, images and playback URLs require live authorization.
        const views = model.home.sections.map(section => section.viewType);
        void storage.set(key, JSON.stringify({ account, views })).catch(() => {});
        return { ...model, libraryOrders: orders, catalogScope: session.catalogScope };
      });
    },
    async fetchPage(slotId: string, revision: string, sectionId: string, offset: number, order?: SourceLibrarySort, descending?: boolean, owner?: AbortSignal) {
      owner?.throwIfAborted();
      const runtime = requirePlayable(slotId);
      if (!runtime.session.fetchPage) throw new Error('unsupported');
      return readCardPage(runtime, owner, signal => runtime.session.fetchPage!(revision, sectionId, offset, order, descending, signal));
    },
    async libraryFilters(slotId: string, revision: string, scope: import('@mediamanager/plugin-sdk').SourceLibraryScope, owner?: AbortSignal) {
      owner?.throwIfAborted();
      const session = requirePlayable(slotId).session;
      if (!session.libraryFilters) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.libraryFilters!(revision, scope, signal));
    },
    async libraryPage(slotId: string, revision: string, query: SourceLibraryRequest, owner?: AbortSignal) {
      owner?.throwIfAborted();
      const runtime = requirePlayable(slotId);
      if (!runtime.session.libraryPage) throw new Error('unsupported');
      return readCardPage(runtime, owner, signal => runtime.session.libraryPage!(revision, query, signal));
    },
    async playlistDirectory(slotId: string, revision: string, offset: number, owner?: AbortSignal) {
      return readLibraryPage(slotId, 'online', owner, signal => {
        const { session } = requirePlayable(slotId);
        if (!session.playlistDirectory) throw new Error('forbidden');
        return session.playlistDirectory(revision, offset, signal);
      });
    },
    async mediaList(slotId: string, revision: string, id: string, offset: number, options?: { playback: true }, owner?: AbortSignal) {
      return readLibraryPage(slotId, 'online', owner, async signal => {
        const { session } = requirePlayable(slotId);
        if (!session.mediaList) throw new Error('forbidden');
        const page = await session.mediaList(revision, id, offset, options, signal);
        if (page.id !== id) throw new Error('configuration-changed');
        if (page.canDelete && (options?.playback || !session.reviewListDeletion || !session.deleteMediaList)) {
          return { ...page, canDelete: false };
        }
        return page;
      });
    },
    async reviewListDeletion(slotId: string, revision: string, target: SourceListTarget) {
      const { id, title, kind, membershipRevision } = target;
      return withRevocableWrite(slotId, 'list', async (session, signal) => {
        if (!session.reviewListDeletion || !session.deleteMediaList) throw new Error('forbidden');
        const review = await session.reviewListDeletion(revision, { id, title, kind, membershipRevision }, signal);
        if (signal.aborted || review.id !== id || review.title !== title || review.kind !== kind ||
          review.membershipRevision !== membershipRevision || typeof review.review !== 'string' || !review.review ||
          review.paths !== undefined && (!Array.isArray(review.paths) || !review.paths.every(path => typeof path === 'string' && path))) {
          throw new Error('configuration-changed');
        }
        // Keep the accepted display values outside both the provider and the
        // view. In-process hosts do not get a Worker copy for free.
        const value = { id, title, kind, membershipRevision, review: review.review, paths: review.paths?.slice() };
        listDeletions.set(slotId, { revision, session, value });
        return { ...value, paths: value.paths?.slice() };
      });
    },
    async deleteMediaList(slotId: string, revision: string, confirmed: SourceListDeletion) {
      const pending = listDeletions.get(slotId);
      if (!pending || pending.revision !== revision || pending.value.review !== confirmed.review ||
        pending.value.id !== confirmed.id || pending.value.title !== confirmed.title || pending.value.kind !== confirmed.kind ||
        pending.value.membershipRevision !== confirmed.membershipRevision ||
        JSON.stringify(pending.value.paths) !== JSON.stringify(confirmed.paths)) throw new Error('configuration-changed');
      return withRevocableWrite(slotId, 'list', (session, signal) => {
        if (session !== pending.session || !session.deleteMediaList) throw new Error('forbidden');
        return session.deleteMediaList(revision, pending.value, signal);
      });
    },
    async playlistSettings(slotId: string, revision: string, id: string) {
      return withPersonalAccess(slotId, 'online', () => {
        const { session } = requirePlayable(slotId);
        if (!session.playlistSettings || !session.savePlaylistSettings) throw new Error('forbidden');
        return session.playlistSettings(revision, id);
      });
    },
    async savePlaylistSettings(slotId: string, revision: string, change: SourcePlaylistSettingsChange) {
      return withRevocableWrite(slotId, 'list', (session, signal) => {
        if (!session.savePlaylistSettings) throw new Error('forbidden');
        return session.savePlaylistSettings(revision, change, signal);
      });
    },
    async reviewPlaylistAddition(slotId: string, revision: string, target: SourcePlaylistAddition) {
      return withRevocableWrite(slotId, 'list', async (session, signal) => {
        if (!session.editPlaylist) throw new Error('forbidden');
        const selection = JSON.stringify([target.id, target.itemIds]);
        const summary = await session.reviewPlaylistAddition?.(revision, { ...target, itemIds: [...target.itemIds] }, signal);
        if (signal.aborted) throw new Error('forbidden');
        if (summary === undefined) return;
        const { review, itemCount, containsDuplicates } = summary;
        if (!review || typeof review !== 'string' || typeof containsDuplicates !== 'boolean' ||
          !Number.isSafeInteger(itemCount) || itemCount < 1) throw new Error('response');
        listAdditions.set(slotId, { revision, session, review, selection });
        return { review, itemCount, containsDuplicates };
      });
    },
    async editPlaylist(slotId: string, revision: string, change: SourcePlaylistEdit) {
      const preview = listAdditions.get(slotId);
      return withRevocableWrite(slotId, 'list', (session, signal) => {
        if (!session.editPlaylist) throw new Error('forbidden');
        if (change.type === 'add' && change.decision && (!preview || preview.revision !== revision || preview.session !== session ||
          preview.review !== change.decision.review || preview.selection !== JSON.stringify([change.id, change.itemIds])))
          throw new Error('configuration-changed');
        return session.editPlaylist(revision, change, signal);
      });
    },
    async collectionDirectory(slotId: string, revision: string, offset: number, owner?: AbortSignal) {
      return readLibraryPage(slotId, 'online', owner, signal => {
        const { session } = requirePlayable(slotId);
        if (!session.collectionDirectory) throw new Error('forbidden');
        return session.collectionDirectory(revision, offset, signal);
      });
    },
    async editCollection(slotId: string, revision: string, change: SourceCollectionEdit) {
      return withRevocableWrite(slotId, 'list', (session, signal) => {
        if (!session.editCollection) throw new Error('forbidden');
        return session.editCollection(revision, change, signal);
      });
    },
    async resolveMediaLink(slotId: string, input: string) {
      const { slot, session } = requirePlayable(slotId);
      const url = scopedMediaLink(slot.address, input);
      if (!url || !slot.capabilities.includes('streamExtractor') || !session.resolveMediaLink) throw new Error('forbidden');
      return withPersonalAccess(slotId, 'online', () => session.resolveMediaLink!(url));
    },
    async searchCatalog(slotId: string, revision: string, query: SourceSearchRequest, owner?: AbortSignal) {
      owner?.throwIfAborted();
      const runtime = requirePlayable(slotId);
      if (!runtime.session.searchCatalog || isMediaAddress(query.text)) throw new Error('unsupported');
      const read = (signal: AbortSignal) => runtime.session.searchCatalog!(revision, query, signal);
      return query.text.trim() ? readCardPage(runtime, owner, read) : readLibraryPage(slotId, 'online', owner, read);
    },
    async recordSearch(slotId: string, revision: string, ids: readonly string[]) {
      const session = requirePlayable(slotId).session;
      if (!session.recordSearch) throw new Error('unsupported');
      return withPersonalAccess(slotId, 'online', () => session.recordSearch!(revision, ids));
    },
    async clearSearchHistory(slotId: string, revision: string, historyRevision: string) {
      return withRevocableWrite(slotId, 'presentation', (session, signal) => {
        if (!session.clearSearchHistory || !historyRevision) throw new Error('forbidden');
        return session.clearSearchHistory(revision, historyRevision, signal);
      });
    },
    async homeEditor(slotId: string, revision: string) {
      const session = requirePlayable(slotId).session;
      if (!session.homeEditor) throw new Error('unsupported');
      return withPersonalAccess(slotId, 'online', () => session.homeEditor!(revision));
    },
    async homeCandidates(slotId: string, revision: string, request: import('@mediamanager/plugin-sdk').SourceHomeCandidateRequest) {
      const session = requirePlayable(slotId).session;
      if (!session.homeCandidates) throw new Error('unsupported');
      return withPersonalAccess(slotId, 'online', () => session.homeCandidates!(revision, request));
    },
    async editHome(slotId: string, revision: string, change: SourceHomeEdit) {
      return withRevocableWrite(slotId, 'presentation', (session, signal) => {
        if (!session.editHome) throw new Error('unsupported');
        return session.editHome(revision, change, signal);
      });
    },
    async updatePresentation(slotId: string, revision: string, patch: SourcePresentationPatch) {
      return withRevocableWrite(slotId, 'presentation', (session, signal) => {
        if (!session.updatePresentation) throw new Error('unsupported');
        return session.updatePresentation(revision, patch, signal);
      });
    },
    async refreshItem(slotId: string, revision: string, itemId: string, options: SourceItemRefreshRequest) {
      return withRevocableWrite(slotId, 'presentation', (session, signal) => {
        if (!session.refreshItem) throw new Error('unsupported');
        return session.refreshItem(revision, itemId, options, signal);
      });
    },
    async setPlayed(slotId: string, itemId: string, played: boolean) {
      const { session, slot } = requirePlayable(slotId);
      if (!session.setPlayed) throw new Error('unsupported');
      const requestedAt = Date.now();
      const revision = await withPersonalAccess(slotId, 'online', async current => {
        const order = await mediaStore?.nextWatchRevision();
        if (!current()) throw Error('forbidden');
        await session.setPlayed!(itemId, played);
        return order;
      });
      if (revision !== undefined) await mediaStore?.applyPlayedChange(slotId, slot.loginRevision ?? 0, itemId, played, requestedAt, revision);
    },
    setCardFavorite(slotId: string, card: Pick<SourceMediaCard, 'id' | 'kind' | 'versionId'>, favorite: boolean) {
      return changeFavorite(slotId, card, favorite);
    },
    async hideFromResume(slotId: string, itemId: string, hidden: boolean) {
      const session = requirePlayable(slotId).session;
      if (!session.hideFromResume) throw new Error('unsupported');
      await withPersonalAccess(slotId, 'online', () => session.hideFromResume!(itemId, hidden));
    },
    async liveChannelTags(slotId: string, offset = 0, search = '', owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.listChannelTags) throw new Error('unsupported');
      const limit = 20;
      const rows = await readLibraryPage(slotId, 'online', owner, signal => session.listChannelTags!(offset, limit + 1, search.trim(), signal));
      const ids = new Set<string>();
      const entries = rows.slice(0, limit).map(row => {
        if (typeof row?.id !== 'string' || !row.id || ids.has(row.id) || typeof row.name !== 'string' || !row.name.trim()) {
          throw new Error('response');
        }
        ids.add(row.id);
        return { id: row.id, name: row.name };
      });
      return { entries, next: rows.length > limit ? offset + limit : null };
    },
    async liveChannels(slotId: string, offset = 0, favorites = false, settings?: SourceChannelQuery, owner?: AbortSignal) {
      const session = liveSession(slotId);
      const list = favorites ? session.listFavoriteChannels : session.listChannels;
      if (!list || settings?.tagIds?.length && !session.listChannelTags) throw new Error('unsupported');
      const limit = 12;
      const rows = await readLibraryPage(slotId, 'online', owner, signal => list.call(session, offset, limit + 1, settings, signal));
      const entries = rows.slice(0, limit).map(row => settings?.showGuideChannelNumber === false ? { ...row, number: undefined } : row);
      return { entries, next: rows.length > limit ? offset + limit : null,
        favoritesAvailable: !!session.listFavoriteChannels, favoriteActionAvailable: !!session.setFavorite,
        tagsAvailable: !!session.listChannelTags,
        recordingsAvailable: !!session.listRecordings, timersAvailable: !!session.listRecordingTimers,
        programTimerAvailable: programTimerAccess(session),
        recordingOptionsAvailable: !!session.recordingDefaults, suggestionsAvailable: !!session.listSuggestedPrograms,
        seriesTimeBasis: session.seriesTimeBasis ?? 'server' };
    },
    async setChannelFavorite(slotId: string, channelId: string, favorite: boolean) {
      // Channel identities belong to one account. Never resolve a movie edition or
      // enqueue a cross-source watch event for this change.
      const session = liveSession(slotId);
      if (!session.setFavorite) throw new Error('unsupported');
      await withPersonalAccess(slotId, 'online', () => session.setFavorite!(channelId, favorite));
    },
    async livePrograms(slotId: string, startIso: string, endIso: string, channelIds: readonly string[], owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.epgGrid) throw new Error('unsupported');
      return channelIds.length ? readLibraryPage(slotId, 'online', owner, signal => session.epgGrid!(startIso, endIso, channelIds, signal)) : [];
    },
    async liveProgram(slotId: string, target: Pick<SourceMediaCard, 'id' | 'channelId' | 'broadcast'>, owner?: AbortSignal) {
      const session = liveSession(slotId);
      const entry = await resolveBroadcast(slotId, session, target, owner);
      return { entry, recordingOptionsAvailable: !!session.recordingDefaults, programTimerAvailable: programTimerAccess(session),
        seriesTimeBasis: session.seriesTimeBasis ?? 'server' };
    },
    async recordingForProgram(slotId: string, expected: SourceEpgProgram, owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.recordingForProgram || !session.programDetails || !expected.timerId) return;
      const airing = await resolveBroadcast(slotId, session, { id: expected.id, channelId: expected.channelId,
        broadcast: { startIso: expected.startIso, endIso: expected.endIso } }, owner);
      if (liveSession(slotId) !== session) throw new Error('forbidden');
      if (airing.timerId !== expected.timerId) return;
      const copy = await readLibraryPage(slotId, 'online', owner, signal => session.recordingForProgram!(airing, signal));
      if (liveSession(slotId) !== session) throw new Error('forbidden');
      if (copy?.id && copy.inProgress && copy.canPlay && copy.timerId === expected.timerId) return copy;
    },
    async programTimer(slotId: string, expected: Pick<SourceEpgProgram, 'id' | 'channelId' | 'startIso' | 'endIso' | 'timerId' | 'seriesTimerId'>,
      series: boolean, owner?: AbortSignal) {
      const session = liveSession(slotId, true);
      if (!programTimerAccess(session)) throw new Error('unsupported');
      const id = series ? expected.seriesTimerId : expected.timerId;
      if (!id) throw new Error('timer-changed');
      const entry = await resolveBroadcast(slotId, session, { id: expected.id, channelId: expected.channelId,
        broadcast: { startIso: expected.startIso, endIso: expected.endIso } }, owner);
      if (id !== (series ? entry.seriesTimerId : entry.timerId)) throw new Error('timer-changed');
      if (liveSession(slotId, true) !== session) throw new Error('forbidden');
      const timer = await readLibraryPage(slotId, 'online', owner, signal => session.recordingTimer!(id, series, undefined, signal));
      // A series rule can point to the pilot or a different channel. The
      // freshly resolved rule link is authoritative for subsequent airings.
      if (timer.id !== id || timer.series !== series || !series && (
        timer.channelId && timer.channelId !== entry.channelId || timer.programId && timer.programId !== entry.id ||
        timer.startIso && Date.parse(timer.startIso) !== Date.parse(entry.startIso) ||
        timer.endIso && Date.parse(timer.endIso) !== Date.parse(entry.endIso))) {
        throw new Error('timer-changed');
      }
      return timer;
    },
    async liveGuideRange(slotId: string, owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.guideRange) return;
      const range = await readLibraryPage(slotId, 'online', owner, signal => session.guideRange!(signal));
      const start = Date.parse(range.startIso), end = Date.parse(range.endIso);
      if (!(start < end) || end - start > 366 * 86400000) throw new Error('response');
      return { startIso: new Date(start).toISOString(), endIso: new Date(end).toISOString() };
    },
    async suggestedPrograms(slotId: string, filter: SourceProgramFilter, offset = 0, owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.listSuggestedPrograms) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.listSuggestedPrograms!(filter, offset, 24, signal));
    },
    async recordings(slotId: string, offset = 0, owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.listRecordings) throw new Error('unsupported');
      const page = await readLibraryPage(slotId, 'online', owner, signal => session.listRecordings!(offset, 30, signal));
      return { next: page.next, entries: page.entries.map(row => ({ ...row,
        timerId: row.inProgress && session.recordingTimer && session.cancelRecordingTimer ? row.timerId : undefined,
        canPlay: row.canPlay && session.playbackAllowed !== false && !!session.prepare && !!session.update,
      })) };
    },
    async activeRecordingTimer(slotId: string, recordingId: string, timerId: string, owner?: AbortSignal) {
      const session = liveSession(slotId, true);
      if (!session.recordingTimer || !session.cancelRecordingTimer) throw new Error('unsupported');
      if (!recordingId || !timerId) throw new Error('timer-changed');
      const timer = await readLibraryPage(slotId, 'online', owner, signal => session.recordingTimer!(timerId, false, recordingId, signal));
      if (liveSession(slotId, true) !== session) throw new Error('forbidden');
      if (timer.series || timer.id !== timerId || timer.recordingId !== recordingId) throw new Error('timer-changed');
      return timer;
    },
    async recordingTimers(slotId: string, owner?: AbortSignal) {
      const session = liveSession(slotId);
      if (!session.listRecordingTimers) throw new Error('unsupported');
      return { entries: await readLibraryPage(slotId, 'online', owner, signal => session.listRecordingTimers!(signal)), seriesTimeBasis: session.seriesTimeBasis ?? 'server' };
    },
    async recordingDefaults(slotId: string, request: Omit<SourceRecordingScheduleRequest, 'options'>, owner?: AbortSignal) {
      const session = liveSession(slotId, true);
      if (!session.recordingDefaults) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.recordingDefaults!(request, signal));
    },
    async scheduleRecording(slotId: string, request: SourceRecordingScheduleRequest) {
      const session = liveSession(slotId, true);
      if (!session.scheduleRecording) throw new Error('unsupported');
      return withRevocableWrite(slotId, 'recording', (_, signal) => session.scheduleRecording!(request, signal));
    },
    async editRecordingTimer(slotId: string, id: string, series: boolean, edit: SourceRecordingEdit) {
      const session = liveSession(slotId, true);
      if (!session.editRecordingTimer) throw new Error('unsupported');
      await withRevocableWrite(slotId, 'recording', (_, signal) => session.editRecordingTimer!(id, series, edit, signal));
    },
    async cancelRecordingTimer(slotId: string, id: string, series: boolean, expected?: SourceRecordingTimer) {
      const session = liveSession(slotId, true);
      if (!session.cancelRecordingTimer) throw new Error('unsupported');
      await withRevocableWrite(slotId, 'recording', (_, signal) => session.cancelRecordingTimer!(id, series, expected, signal));
    },
    async prepareLiveChannel(slotId: string, channelId: string, supported: readonly string[], useDecoder: boolean,
      signal?: AbortSignal): Promise<LibraryStream> {
      signal?.throwIfAborted();
      const session = liveSession(slotId);
      if (!session.prepareLiveChannel || !session.update) throw new Error('unsupported');
      // A profile can lock and unlock while the guide is still mounted.
      // Retire that allocation independently of the player's own lifetime.
      const tuner = new AbortController();
      const lifetime = signal ? AbortSignal.any([signal, tuner.signal]) : tuner.signal;
      return preparePlayback(slotId, session, 0, async () => {
        try {
          return { ...await session.prepareLiveChannel!(channelId, supported, useDecoder, lifetime), isLive: true };
        } catch (reason) {
          // A worker can lose the AbortError prototype. Use the actual owners
          // after the provider has had a chance to release a late allocation.
          signal?.throwIfAborted();
          if (tuner.signal.aborted) throw new Error('request', { cause: reason });
          throw reason;
        }
      }, { tier: 'Video', signal, tuner });
    },
    restorePersistedState,
    refreshAccess,
    subscribeCatalogRevoked(listener: (slotId: string) => void) {
      catalogListeners.add(listener);
      return () => { catalogListeners.delete(listener); };
    },
    cancelDeviceSignIn,
    async setLocale(nextLocale: string): Promise<void> {
      if (typeof nextLocale === 'string' && nextLocale.trim()) {
        defaultLocale = nextLocale.trim();
        await refreshCatalogLocales();
      }
    },

    resolveDeliveryRoute(context: StreamRouteContext) {
      return resolveStreamDeliveryRoute(context);
    },

    async listPlugins(): Promise<RegisteredSourcePluginInfo[]> {
      return pluginInfos();
    },

    async detectSource(address: string, pluginId?: string) {
      const available = (id: string) => !closed && enabledPlugins.has(id) && !disabling.has(id)
        && (pluginId === undefined || pluginId === id);
      const candidates = plugins.filter(plugin => available(plugin.manifest.id)).map(plugin => plugin.manifest);
      const detected = await detectServer(address, candidates, options.fetchSource);
      return detected && available(detected.id) ? detected : undefined;
    },

    async setPluginEnabled(pluginId: string, enabled: boolean): Promise<RegisteredSourcePluginInfo[]> {
      if (closed) throw Error('closed');
      if (!pluginMap.has(pluginId)) throw new Error('response');
      if (disabling.has(pluginId)) throw new Error('unavailable');
      const revision = Symbol();
      sourceRevisions.set(pluginId, revision);
      preferenceRevision++;
      if (enabled) {
        await mediaStore?.setPluginEnabled(pluginId, true);
        if (closed || sourceRevisions.get(pluginId) !== revision) throw Error('unavailable');
        preferenceRevision++;
        disabledPlugins.delete(pluginId);
        enabledPlugins.add(pluginId);
      } else {
        disabling.add(pluginId);
        try {
          catalogRevision++;
          for (const [id, runtime] of runtimes) if (runtime.slot.pluginId === pluginId) {
            runtime.grantEpoch = (runtime.grantEpoch ?? 0) + 1;
            revokeAdmin(id);
            revokePersonalAccess(id);
          }
          await cancelSourceRequests(pluginId);
          const slots = (mediaStore ? await mediaStore.listConnectionSlots() : savedSlots())
            .filter(slot => slot.pluginId === pluginId);
          const ids = new Set(slots.map(slot => slot.slotId));
          await Promise.allSettled(Array.from(negotiating, ([pending, attempt]) => ids.has(attempt.slotId) ? pending : undefined));
          // A failed stop must not destroy the token or the account's cached data.
          const reports = await Promise.allSettled(Array.from(playbackSessions, ([id, binding]) => ids.has(binding.slotId)
            ? hub.update(id, 'stop', binding.position, binding.paused, binding.tracks) : undefined));
          if (reports.some(report => report.status === 'rejected')) throw Error('stop-failed');
          await mediaStore?.setPluginEnabled(pluginId, false);
          preferenceRevision++;
          disabledPlugins.add(pluginId);
          enabledPlugins.delete(pluginId);
          await Promise.all(slots.map(slot => disconnectSlotInternal(slot.slotId)));
        } finally { disabling.delete(pluginId); }
      }
      return pluginInfos();
    },

    async openDiscoveryCatalog(pluginId: string, settings?: { values: SourcePluginFieldValues; slotId?: string; reset?: boolean }): Promise<ConnectionSlot> {
      const provider = pluginInfos().find(item => item.id === pluginId && item.directDiscovery);
      if (!provider || !(provider.enabled || provider.onDemand)) throw new Error('forbidden');
      const check = sourceRequest(pluginId, provider.onDemand);
      const previous = (await hub.connectionOverview()).slots.find(slot => slot.pluginId === pluginId
        && (!settings?.slotId || slot.slotId === settings.slotId));
      check();
      if (previous && !settings) {
        if (mediaStore) await checkSourcePreference(pluginId);
        check();
        return previous;
      }
      if (settings?.slotId && !previous) throw new Error('unavailable');
      const values = pluginInputValues(provider.uiSchema, settings?.values ?? defaultValuesForSchema(provider.uiSchema));
      if (provider.onDemand) {
        // A deliberate first visit may opt in only while no window has opted out.
        if (mediaStore) {
          await mediaStore.setPluginEnabled(pluginId, true, true);
          const enabled = (await mediaStore.listPluginEnabledStates()).get(pluginId);
          check();
          preferenceRevision++;
          if (!enabled) {
            if (enabled === false) disabledPlugins.add(pluginId);
            throw Error('forbidden');
          }
        }
        enabledPlugins.add(pluginId);
      }
      return hub.connectSlot({ pluginId, deviceId: previous?.deviceId ?? createId(), values,
        reauthenticateSlotId: previous?.slotId, reuseDiscoveryKey: !settings?.reset });
    },

    async connectSlot(input: ConnectSlotRequest): Promise<ConnectionSlot> {
      const plugin = pluginMap.get(input.pluginId);
      if (!plugin) throw new Error('response');
      const check = sourceRequest(input.pluginId);
      if (input.reauthenticateSlotId && locked.has(input.reauthenticateSlotId) && !hasPassword(plugin, input)) throw new Error('unauthorized');
      const slotId = createId();
      const context = await beginAuthentication(plugin, slotId, input, check);
      try {
        check();
        if (context.signal.aborted) throw Error('closed');
        const session = await plugin.connect(input.values, context);
        return await registerConnection(plugin, input, slotId, session, context.signal);
      }
      catch (error) {
        await clearConnectionStorage(plugin.manifest.id, slotId);
        throw error;
      } finally { starting.delete(slotId); }
    },

    async beginDeviceSignIn(input: ConnectSlotRequest): Promise<DeviceSignInChallenge> {
      if (input.reauthenticateSlotId && protectedSlots.has(input.reauthenticateSlotId)) throw new Error('forbidden');
      const plugin = pluginMap.get(input.pluginId);
      if (!plugin?.beginDeviceSignIn || !plugin.manifest.sourceCapabilities?.includes('deviceSignIn')) throw new Error('unsupported');
      const check = sourceRequest(input.pluginId);
      await Promise.all(Array.from(pendingDeviceSignIns, ([id, pending]) =>
        pending.challenge.expiresAtMs <= Date.now() ? cancelDeviceSignIn(id) : undefined));
      check();
      const id = createId();
      const context = await beginAuthentication(plugin, id, input, check);
      const address = context.address;
      let challenge: SourceDeviceSignIn | undefined;
      try {
        check();
        if (context.signal.aborted) throw Error('closed');
        challenge = await plugin.beginDeviceSignIn(input.values, context);
        if (context.signal.aborted) throw new Error('device-sign-in-cancelled');
        const { code, verificationUrl, qrUrl, expiresAtMs, pollIntervalMs } = challenge;
        if (typeof code !== 'string' || (!code.trim() && !qrUrl) || code.length > 64 || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()
          || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 1000 || typeof challenge.poll !== 'function') throw new Error('response');
        if (verificationUrl) {
          const target = new URL(verificationUrl);
          if (target.protocol !== 'https:' || target.username || target.password) throw new Error('response');
        }
        if (qrUrl !== undefined) {
          if (typeof qrUrl !== 'string' || qrUrl.length > 1024 || /[^\x21-\x7e]/.test(qrUrl)) throw Error('response');
          const target = new URL(qrUrl);
          if (target.protocol !== 'https:' || target.username || target.password || target.href !== qrUrl
            || !(plugin.manifest.networkOrigins?.includes(target.origin) || (address && target.origin === new URL(address).origin))) {
            throw Error('response');
          }
        }
        pendingDeviceSignIns.set(id, { plugin, input, challenge, controller: new AbortController() });
        return { id, code, verificationUrl, expiresAtMs, pollIntervalMs, ...(qrUrl ? { qrUrl } : {}) };
      } catch (error) {
        try { await challenge?.dispose?.(); }
        finally { await clearConnectionStorage(plugin.manifest.id, id); }
        throw error;
      } finally { starting.delete(id); }
    },

    async pollDeviceSignIn(id: string): Promise<ConnectionSlot | undefined> {
      const pending = pendingDeviceSignIns.get(id);
      if (!pending) throw new Error('device-sign-in-expired');
      if (pending.challenge.expiresAtMs <= Date.now()) {
        await cancelDeviceSignIn(id);
        throw new Error('device-sign-in-expired');
      }
      if (pending.polling) return pending.polling;
      pending.polling = (async () => {
        try {
          if (mediaStore) await checkSourcePreference(pending.plugin.manifest.id);
          if (pending.controller.signal.aborted) throw Error('device-sign-in-cancelled');
          const session = await pending.challenge.poll(pending.controller.signal);
          if (!session) return;
          const slot = await registerConnection(pending.plugin, pending.input, id, session, pending.controller.signal);
          pendingDeviceSignIns.delete(id);
          return slot;
        } catch (error) {
          // A concurrent cancellation owns teardown and waits for this poll.
          if (pendingDeviceSignIns.get(id) === pending) {
            pendingDeviceSignIns.delete(id);
            try { await pending.challenge.dispose?.(); }
            finally { await clearConnectionStorage(pending.plugin.manifest.id, id); }
          }
          throw error;
        } finally { pending.polling = undefined; }
      })();
      return pending.polling;
    },

    async approveDeviceSignIn(slotId: string, code: string): Promise<void> {
      await withRevocableWrite(slotId, 'approval', (session, signal) => {
        const { slot } = requirePlayable(slotId);
        if (!slot.capabilities.includes('approveDeviceSignIn') || !session.approveDeviceSignIn) throw new Error('unsupported');
        const rule = pluginMap.get(slot.pluginId)?.manifest.deviceApproval;
        if (typeof code !== 'string' || code.length > 256) throw new Error('invalid-device-code');
        const value = rule?.ignoreWhitespace ? code.replace(/\s/gu, '') : code.trim();
        const length = Array.from(value).length;
        if (!length || length > 64 || rule?.length !== undefined && length !== rule.length
          || rule?.input === 'numeric' && /\D/u.test(value) || /[\x00-\x1f\x7f]/u.test(value)) throw new Error('invalid-device-code');
        return session.approveDeviceSignIn(value, signal);
      });
    },

    async loadAdminView(slotId: string, page?: string, presentation?: 'form', formats?: SourceAdminFormats, scope?: 'account',
      query?: Readonly<Record<string, unknown>>): Promise<AdminView> {
      const session = requireAdmin(slotId);
      const { capabilities } = runtimes.get(slotId)!.slot;
      const account = scope === 'account';
      const root = capabilities.includes('declarativeAdmin') && !!session.loadAdminState;
      if (query !== undefined && (account || !root || !query || typeof query !== 'object' || Array.isArray(query))) throw Error('forbidden');
      if (account ? !capabilities.includes('declarativeAccount') || !session.loadAccountState
        : scope !== undefined || !root && (!page || !capabilities.includes('declarativeItemAdmin') || !session.loadItemAdminState)) {
        throw new Error('forbidden');
      }
      return adminOperation(slotId, session, account, 'load', async check => {
        adminSnapshots.delete(slotId);
        const state = account ? await session.loadAccountState!(page, locale, formats)
          : root ? await session.loadAdminState!(page, presentation, locale, formats, copyAdminData(query))
          : await session.loadItemAdminState!(page!, presentation, locale, formats);
        check();
        return publishAdminView(slotId, state, session, presentation, account, query !== undefined);
      });
    },

    async browseAdminDirectory(slotId: string, revision: string, fieldId: string, parent?: string) {
      const session = requireAdmin(slotId);
      const snapshot = adminSnapshot(slotId, revision);
      if (snapshot.account) throw new Error('forbidden');
      const section = snapshot.state.schema.sections.find(group => group.fields.some(field => field.id === fieldId));
      const field = section?.fields.find(field => field.id === fieldId);
      const browse = directoryProvider(slotId, session, field?.kind === 'file-picker');
      if (!browse || !field || !adminPathKind(field) || field.options?.length
        || snapshot.state.asymmetricProtectedFields?.includes(fieldId)
        || !(snapshot.state.editableFields?.includes(fieldId) || (session.performAdminAction && section?.fields.some(f => f.kind === 'danger-action'))))
        throw new Error('forbidden');
      const entries = await snapshot.directories.list(field, parent, () =>
        adminRead(slotId, revision, session, () => browse(snapshot.state.baselineSnapshot, fieldId, parent)));
      if (requireAdmin(slotId) !== session) throw new Error('forbidden');
      adminSnapshot(slotId, revision);
      return entries;
    },

    async readAdminResource(slotId: string, revision: string, reference: string, kind: 'script' | 'style') {
      const session = requireAdmin(slotId);
      const { state: snapshot } = adminSnapshot(slotId, revision);
      if (!session.readAdminResource || !snapshot.document || reference.length > 4096 || (kind !== 'script' && kind !== 'style')) throw new Error('forbidden');
      return adminRead(slotId, revision, session, () => session.readAdminResource!(snapshot.baselineSnapshot, reference, kind));
    },

    async readAdminImage(slotId: string, revision: string, fieldId: string) {
      const session = requireAdmin(slotId);
      const { state: snapshot, account } = adminSnapshot(slotId, revision);
      const read = account ? session.readAccountImage : session.readAdminImage;
      const field = snapshot.schema.sections.flatMap(section => section.fields).find(field => field.id === fieldId);
      if (!read || field?.kind !== 'image-preview' || !isUiFieldVisible(field, snapshot.values)
        || !isUiFieldEnabled(field, snapshot.values)) throw new Error('forbidden');
      const image = await adminRead(slotId, revision, session, () => read.call(session, snapshot.baselineSnapshot, fieldId));
      if (!validImagePreview(image)) throw new Error('invalid-setting');
      return image;
    },

    async previewAdminView(slotId: string, revision: string, selection: Readonly<Record<string, unknown>>): Promise<AdminView> {
      const session = requireAdmin(slotId);
      const { state, preview, presentation } = adminSnapshot(slotId, revision);
      if (!session.previewAdminState || !preview) throw new Error('forbidden');
      const selected = previewSelection(state, selection);
      return adminOperation(slotId, session, false, 'write', async check => {
        const next = await session.previewAdminState!({ ...selected }, state.baselineSnapshot);
        check();
        return publishAdminView(slotId, next, session, presentation, false, false, { ...preview, selected });
      });
    },

    async saveAdminView(slotId: string, revision: string, changes: Readonly<Record<string, unknown>>): Promise<AdminView> {
      const session = requireAdmin(slotId);
      const { state: snapshot, directories, presentation, account, preview } = adminSnapshot(slotId, revision);
      const save = account ? session.saveAccountState : session.saveAdminState;
      if (!save) throw new Error('forbidden');
      changes = copyAdminData(changes);
      if (preview && Object.keys(preview.selected).some(key =>
        (Object.hasOwn(changes, key) ? changes[key] : preview.saved[key]) !== preview.selected[key])) throw Error('configuration-changed');
      const fields = snapshot.schema.sections.flatMap(section => section.fields);
      const values = { ...snapshot.values, ...changes };
      for (const [key, value] of Object.entries(changes)) {
        const field = fields.find(field => field.id === key);
        if (!field || !snapshot.editableFields?.includes(key) || !isUiFieldVisible(field, values) || !isUiFieldEnabled(field, values)) throw new Error('forbidden');
        if (fieldValueError(field, value)) throw new Error(field.kind === 'path-rules' ? 'invalid-path-rule' : 'invalid-setting');
        if (adminPathKind(field) && !field.options?.length && value && value !== snapshot.values[key]
          && !directories.allows(field, value)) throw new Error('forbidden');
      }
      return adminOperation(slotId, session, account, 'write', async check => {
        const state = await save.call(session, changes, snapshot.baselineSnapshot);
        check();
        return publishAdminView(slotId, state, session, presentation, account);
      });
    },

    async performAdminAction(slotId: string, revision: string, actionId: string, values: Readonly<Record<string, unknown>>) {
      const session = requireAdmin(slotId);
      const current = adminSnapshot(slotId, revision);
      if (current.running || previewActive(current.preview)) throw new Error('forbidden');
      const { state: snapshot, directories } = current;
      values = copyAdminData(values);
      const draft = { ...snapshot.values, ...values };
      delete draft[actionId];
      const section = snapshot.schema.sections.find(group => group.fields.some(field =>
        field.id === actionId && field.kind === 'danger-action' && isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft)));
      const perform = current.account ? session.performAccountAction?.bind(session) : session.performAdminAction?.bind(session);
      if (!perform || !section) throw new Error('forbidden');
      const action = section.fields.find(field => field.id === actionId)!;
      if (action.attachment && (!Object.hasOwn(values, actionId) || !(action.attachment === 'image'
        ? validImageAttachment(values[actionId]) : fileAttachment(values[actionId], action.extensions, action.maxBytes)))) {
        throw new Error('invalid-setting');
      }
      const inputs = section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft) && isUiFieldEnabled(field, draft) && !snapshot.asymmetricProtectedFields?.includes(field.id));
      if (Object.keys(values).some(key => !(key === actionId && action.attachment)
        && !inputs.some(field => field.id === key))) throw new Error('forbidden');
      for (const field of inputs) {
        const value = values[field.id];
        if (fieldValueError(field, value)) throw new Error('invalid-setting');
        if (adminPathKind(field) && !field.options?.length && value && value !== snapshot.values[field.id]
          && !directories.allows(field, value)) throw new Error('forbidden');
      }
      if (adminPending.has(session)) throw new Error('configuration-changed');
      const controller = action.cancellable ? new AbortController() : undefined;
      current.running = { actionId, controller };
      try {
        return await adminOperation<SourceAdminActionResult>(slotId, session, current.account, 'write', async () => {
          if (controller?.signal.aborted) return { outcome: 'blocked', messageCode: 'operation.cancelled', message: 'Cancelled' };
          const result = await perform(actionId, values, snapshot.baselineSnapshot,
            controller && { id: createId(), signal: controller.signal });
          if (result.outcome === 'completed' && result.itemRemoved && !current.account && adminSnapshots.get(slotId) === current) {
            adminSnapshots.delete(slotId);
          }
          return result;
        });
      } finally { delete current.running; }
    },

    async cancelAdminAction(slotId: string, revision: string, actionId: string) {
      requireAdmin(slotId);
      const { running } = adminSnapshot(slotId, revision);
      if (!running?.controller || running.actionId !== actionId) throw new Error('forbidden');
      running.controller.abort();
    },

    async connectionOverview(): Promise<{
      slots: ConnectionSlot[]; unavailable: string[]; activeSlotId?: string; preferredSlotId?: string;
      accessFailures?: Readonly<Record<string, AccessFailure>>;
      locked?: string[]; protectedSlots?: string[];
      merged: boolean; landing: 'home' | 'discovery' | 'administration' | 'welcome';
    }> {
      const [saved, selectedId, preferred, scope] = await Promise.all([
        mediaStore ? mediaStore.listConnectionSlots() : savedSlots(), mediaStore?.activeSlot(),
        hub.readPreference('preferred_slot'), hub.readPreference('view_scope'),
      ]);
      const slots = saved.filter(visibleSlot)
        .map(s => (runtimes.get(s.slotId) ?? locked.get(s.slotId))?.slot ?? s);
      const unavailable = slots.filter(s => !runtimes.has(s.slotId)).map(s => s.slotId);
      const failures = unavailable.filter(id => !locked.has(id) && accessFailures.has(id));
      const personal = slots.filter(isPersonalMediaSlot);
      const preferredSlotId = personal.find(slot => slot.slotId === preferred)?.slotId ?? personal[0]?.slotId;
      const selected = personal.find(slot => slot.slotId === (selectedId ?? activeSlotId)) ?? personal[0];
      const discovery = slots.filter(slot => !slot.isApiKeyAdmin && !slot.playable);
      const merged = personal.length + discovery.length > 1 && scope !== 'single';
      const catalog = !merged ? discovery.find(slot => slot.slotId === (selectedId ?? activeSlotId)) : undefined;
      const active = catalog ?? selected ?? discovery[0];
      const landing = active ? active.playable ? 'home' : 'discovery' : slots.length ? 'administration' : 'welcome';
      return { slots, unavailable, preferredSlotId, activeSlotId: active?.slotId ?? slots[0]?.slotId,
        ...failures.length && { accessFailures: Object.fromEntries(failures.map(id => [id, accessFailures.get(id)!])) },
        ...protectedSlots.size && { locked: [...locked.keys()], protectedSlots: [...protectedSlots] },
        merged, landing } as const;
    },
    async listSlots(): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      return { slots: orderedSlots(), activeSlotId };
    },

    async searchSyncItems(slotId: string, term: string, offset: number, seriesId?: string) {
      const session = groupSession(slotId);
      if (!session.searchSyncItems) throw new Error('unsupported');
      const results = await withPersonalAccess(slotId, 'online', () => session.searchSyncItems!(term, offset, seriesId));
      if (groupSession(slotId) !== session) throw new Error('forbidden');
      return results;
    },
    async listSyncGroups(slotId: string) {
      const session = groupSession(slotId);
      return withPersonalAccess(slotId, 'online', async () => {
        const canCreate = Boolean(session.createSyncGroup) && (await session.canCreateSyncGroup?.() ?? true);
        const groups = await session.listSyncGroups!();
        if (groupSession(slotId) !== session) throw new Error('forbidden');
        return { groups, canCreate };
      });
    },
    getSyncGroup(slotId: string, groupId: string) { return groupSession(slotId).getSyncGroup(groupId); },
    createSyncGroup(slotId: string, name: string) {
      const session = groupSession(slotId);
      if (!session.createSyncGroup) throw new Error('forbidden');
      if (!name.trim() || name.trim().length > 200) throw new Error('request');
      return session.createSyncGroup(name.trim());
    },
    joinSyncGroup(slotId: string, groupId: string) { return groupSession(slotId).joinSyncGroup(groupId); },
    leaveSyncGroup(slotId: string) { return groupSession(slotId).leaveSyncGroup(); },
    syncClock(slotId: string) { return groupSession(slotId).syncClock(); },
    sendSyncAction(slotId: string, action: SyncAction) { return groupSession(slotId).sendSyncAction(action); },
    decodeSyncEvent(slotId: string, message: unknown) { return groupSession(slotId).decodeSyncEvent(message); },
    async playbackDevices(slotId: string, media: SourceDeviceMedia = 'video'): Promise<PlaybackDevice[]> {
      const owner = deviceSession(slotId, media);
      const devices = await withPersonalAccess(slotId, 'online', () => owner.listPlaybackDevices(media));
      if (owner !== deviceSession(slotId, media)) throw Error('configuration-changed');
      return devices.map(({ remote, ...device }) => {
        const keys = remote && Array.isArray(remote.keys) ? sourceRemoteKeys.filter(key => remote.keys.includes(key)) : [];
        return { ...device, slotId,
          ...remote && typeof remote.revision === 'string' && remote.revision && (keys.length || remote.text === true) &&
            { remote: { revision: remote.revision, keys, ...remote.text === true && { text: true } } },
          ...owner.readDeviceQueue && device.playing?.revision && device.playing.queue && { canReviewQueue: true } };
      });
    },
    async readDeviceQueue(device: PlaybackDevice): Promise<ReviewedDeviceQueue> {
      const { slotId, id, playing } = device;
      const owner = deviceSession(slotId);
      const revision = playing?.revision;
      if (!device.canReviewQueue || !owner.readDeviceQueue || !revision || !playing.queue) throw Error('forbidden');
      const value = await withPersonalAccess(slotId, 'online', () => owner.readDeviceQueue!(id, revision));
      if (deviceSession(slotId) !== owner || !value || typeof value.revision !== 'string' || !value.revision ||
          value.index !== playing.queue.index || !Number.isSafeInteger(value.index) || value.index < 0 ||
          !Array.isArray(value.entries) || value.entries.length !== playing.queue.length || !value.entries[value.index] ||
          value.entries.some(row => typeof row?.title !== 'string' || !row.title.trim() || typeof row.queueId !== 'string' || !row.queueId) ||
          new Set(value.entries.map(row => row.queueId)).size !== value.entries.length) throw Error('configuration-changed');
      const mode = (value: unknown) => owner.editDeviceQueue && (value === 'direct' || value === 'restart') ? value : undefined;
      return { slotId, deviceId: id, deviceRevision: revision, revision: value.revision, index: value.index,
        entries: value.entries.map(row => ({ queueId: row.queueId, title: row.title })),
        select: mode(value.select), move: mode(value.move), remove: !!owner.editDeviceQueue && value.remove === true };
    },
    async editDeviceQueue(queue: ReviewedDeviceQueue, edit: DeviceQueueEdit) {
      const owner = deviceSession(queue.slotId);
      if (!queue.deviceRevision || !queue.revision || !owner.editDeviceQueue) throw Error('forbidden');
      const reviewed = new Set(queue.entries.map(entry => entry.queueId));
      if (edit.type === 'remove-entries') {
        if (!queue.remove || !edit.queueIds.length || new Set(edit.queueIds).size !== edit.queueIds.length ||
            edit.queueIds.some(id => !reviewed.has(id))) throw Error('forbidden');
      } else if (edit.type === 'move-entry') {
        if (!queue.move || !reviewed.has(edit.queueId) || !Number.isSafeInteger(edit.index) || edit.index < 0 ||
            edit.index >= queue.entries.length || edit.queueId === queue.entries[edit.index]?.queueId) throw Error('forbidden');
      } else if (edit.type !== 'select-entry' || !queue.select || !reviewed.has(edit.queueId)) throw Error('forbidden');
      await withRevocableWrite(queue.slotId, 'device', (_, signal) =>
        owner.editDeviceQueue!(queue.deviceId, queue.deviceRevision, queue.revision, edit, signal));
    },
    previewOnDevice(target: Pick<PlaybackDevice, 'id' | 'slotId'>, item: Pick<DeviceItem, 'id' | 'slotId' | 'media'>) {
      if (!item.slotId || item.slotId !== target.slotId || !item.id) throw Error('forbidden');
      return sendDeviceCommand(target.slotId, target.id, { type: 'preview', itemId: item.id, ...item.media && { media: item.media } });
    },
    enqueueOnDevice(target: Pick<PlaybackDevice, 'id' | 'slotId'> & { revision: string },
      movie: Pick<DeviceItem, 'id' | 'slotId' | 'media'>, placement: 'next' | 'last') {
      if (!movie.slotId || movie.slotId !== target.slotId) throw Error('forbidden');
      if (!target.revision || !['next', 'last'].includes(placement)) throw Error('configuration-changed');
      return sendDeviceCommand(target.slotId, target.id, {
        type: 'enqueue', placement, itemIds: [movie.id], ...movie.media && { media: movie.media },
      }, target.revision);
    },
    playOnDevice(target: Pick<PlaybackDevice, 'id' | 'slotId'>, movie: DeviceItem,
      position: number, tracks: { audio?: number; subtitle?: number } = {}, playlist?: import('./home.ts').VideoPlaylist) {
      if (!movie.slotId || movie.slotId !== target.slotId) throw Error('forbidden');
      if (playlist) {
        if (playlist.slotId !== target.slotId) throw Error('forbidden');
        const selected = playlist.entries[playlist.index];
        if (!Number.isSafeInteger(playlist.index) || !selected || selected.id !== movie.id || selected.versionId !== movie.versionId ||
            playlist.entries.some(entry => !entry.id)) throw Error('configuration-changed');
      }
      if (movie.media === 'audio' && (tracks.audio !== undefined || tracks.subtitle !== undefined)) throw Error('forbidden');
      return sendDeviceCommand(target.slotId, target.id, {
        type: 'play', itemId: movie.id, versionId: movie.versionId, position, audio: tracks.audio, subtitle: tracks.subtitle,
        ...movie.media && { media: movie.media },
        ...playlist && { queue: { itemIds: playlist.entries.map(entry => entry.id), index: playlist.index } },
      });
    },
    controlDevice(target: Pick<PlaybackDevice, 'id' | 'slotId'> & { revision?: string }, command: DeviceTransport | SourceRemoteInput) {
      if (command.type === 'remote-key' || command.type === 'remote-text') {
        if (!target.revision || !(command.type === 'remote-key' ? sourceRemoteKeys.includes(command.key) : validRemoteText(command.text))) {
          throw Error('forbidden');
        }
        return sendDeviceCommand(target.slotId, target.id, command, target.revision);
      }
      if (!['pause', 'resume', 'toggle', 'stop', 'seek', 'seek-relative', 'volume', 'volume-up', 'volume-down', 'mute', 'unmute', 'toggle-mute',
        'audio-track', 'subtitle-track', 'previous', 'next', 'repeat', 'shuffle', 'rewind', 'fast-forward'].includes(command.type)) throw Error('forbidden');
      return sendDeviceCommand(target.slotId, target.id, command, target.revision);
    },
    async receiverPreview(slotId: string, id: string, signal?: AbortSignal) {
      const owner = deviceSession(slotId);
      const listening = () => {
        const receiver = receivers.get(slotId);
        return receiver?.enabled && receiver.owner === owner;
      };
      if (!owner.receiverPreview || !listening()) throw Error('forbidden');
      const card = await withPersonalAccess(slotId, 'online', () => {
        signal?.throwIfAborted();
        if (!listening()) throw Error('forbidden');
        return owner.receiverPreview!(id, signal);
      });
      signal?.throwIfAborted();
      if (deviceSession(slotId) !== owner || !listening() || card.id !== id || !card.title?.trim()) throw Error('configuration-changed');
      return card;
    },
    async receiverMedia(slotId: string, id: string, versionId?: string): Promise<LibraryReceiverMedia> {
      const owner = deviceSession(slotId);
      if (!owner.receiverMedia || !runtimes.get(slotId)?.slot.capabilities.includes('audioCasting')) {
        return { kind: 'video', movie: await hub.details(id, versionId, slotId) };
      }
      const media = await withPersonalAccess(slotId, 'online', () => owner.receiverMedia!(id, versionId));
      if (deviceSession(slotId, 'audio') !== owner) throw Error('configuration-changed');
      if (media.kind === 'audio') {
        if (media.track.id !== id || versionId !== undefined && media.versionId !== versionId ||
            media.track.isAudiobook && !runtimes.get(slotId)?.slot.capabilities.includes('audiobooks')) throw Error('forbidden');
        return { kind: 'audio', slotId, track: media.track, versionId: media.versionId };
      }
      if (media.kind !== 'video' || media.movie.id !== id || media.movie.missing ||
          versionId && versionId !== media.movie.versionId) throw Error('configuration-changed');
      return { kind: 'video', movie: { ...media.movie, slotId,
        ...(!owner.setPlayed || media.movie.growingRecording) && { canSetPlayed: false },
        ...owner.readDanmakuSidecar && media.movie.danmakuSidecars?.length !== 0 && { canReadDanmakuSidecar: true } } };
    },
    setPlaybackReceiver(slotId: string, enabled: boolean, controls?: import('@mediamanager/plugin-sdk').SourceReceiverControls) {
      if (!enabled) return withdrawReceiver(slotId);
      const owner = deviceSession(slotId);
      const audio = owner.receiverMedia && runtimes.get(slotId)?.slot.capabilities.includes('audioCasting');
      const supported = controls && { ...controls, ...controls.audioPlayback && !audio && { audioPlayback: false },
        ...controls.itemPreviews && !owner.receiverPreview && { itemPreviews: false } };
      return withRevocableWrite(slotId, 'device', (_, signal) =>
        announceReceiver(slotId, owner, true, supported, signal));
    },
    async decodeDeviceCommand(slotId: string, message: unknown) {
      const owner = deviceSession(slotId);
      const command = await withPersonalAccess(slotId, 'online', async () => owner.decodeDeviceCommand(message));
      if (deviceSession(slotId) !== owner) throw Error('configuration-changed');
      return command;
    },
    realtimeSlots(): RealtimeSlot[] {
      const slots: RealtimeSlot[] = [];
      for (const { slot, session } of runtimes.values()) {
        if (slot.isApiKeyAdmin || !session.realtime || !slot.address) continue;
        try {
          const address = new URL(slot.address), socket = new URL(session.realtime.url);
          const protocol = address.protocol === 'https:' ? 'wss:' : address.protocol === 'http:' ? 'ws:' : undefined;
          if (socket.protocol === protocol && socket.host === address.host && !socket.username && !socket.password && !socket.hash) {
            slots.push({ ...session.realtime, slotId: slot.slotId,
              accessReviewIntervalMs: session.reviewAccess ? session.realtime.accessReviewIntervalMs : undefined,
              adminFeeds: slot.capabilities.includes('declarativeAdmin') ? session.realtime.adminFeeds : undefined,
              adminTopics: undefined,
              deviceMessageTypes: slot.capabilities.includes('devicePlayback') ? session.realtime.deviceMessageTypes : undefined,
              syncMessageTypes: slot.capabilities.includes('syncPlay') ? session.realtime.syncMessageTypes : undefined });
          }
        } catch { /* An unsupported realtime endpoint does not invalidate the authenticated HTTP session. */ }
      }
      return slots;
    },

    browseSlotBooks,
    async browseBooks(search: string, offset: number, slotId?: string, owner?: AbortSignal): Promise<LibraryPage & { slotId: string }> {
      if (slotId !== undefined) return browseSlotBooks(slotId, search, offset, owner);
      const readers = orderedSlots().filter(slot => isPersonalMediaSlot(slot) && slot.capabilities.includes('reader')
        && runtimes.get(slot.slotId)?.session.browseBooks);
      const reader = readers.find(slot => slot.slotId === activeSlotId) ?? readers[0];
      if (!reader) throw new Error('unsupported');
      return browseSlotBooks(reader.slotId, search, offset, owner);
    },

    async bookManifest(itemId: string, slotId: string): Promise<LibraryBook> {
      const session = readerSession(slotId);
      if (!session.bookManifest) throw new Error('unsupported');
      revokeReader(slotId);
      const readingId = createId(), controller = new AbortController(), { signal } = controller;
      readingGrants.set(slotId, { readingId, controller });
      try {
        const result = await withPersonalAccess(slotId, 'online', async () => {
          if (signal.aborted) throw new Error('forbidden');
          const book = await session.bookManifest!(itemId, signal);
          if (signal.aborted) throw new Error('forbidden');
          const local = await bookStore(book.id, slotId).read(book.format).catch(() => ({}));
          return { ...book, ...local, slotId, readingId, signal };
        });
        const active = readingGrants.get(slotId);
        if (active?.controller !== controller) throw new Error('forbidden');
        active.book = { id: result.id, format: result.format };
        return result;
      } catch (reason) {
        if (readingGrants.get(slotId)?.controller === controller) revokeReader(slotId);
        throw reason;
      }
    },

    readOffline, withPlaybackTurn,
    async saveOfflinePosition(previous: Promise<void>, slotId: string, save: () => Promise<OfflineProgress | undefined>, forward: boolean) {
      const grant = personalGrant(slotId, 'downloads');
      await previous;
      await grant.verify();
      if (!grant.current()) throw Error('forbidden');
      const saved = await save();
      if (!forward || !saved?.providerIds || !mediaStore || !watchSync || !grant.current()) return;
      const { itemId, mediaSourceId, type, providerIds, updatedAt, revision } = saved;
      const progress = await mediaStore.getWatchProgress(slotId, itemId, mediaSourceId);
      if (!progress || progress.synced || progress.revision !== revision) return;
      const route = (await watchRoutes()).offlineRoute(slotId, grant);
      if (!route) return;
      await watchSync.queueSavedPlayback({ originSlot: route.origin, itemId, mediaSourceId, editionKey: mediaSourceId,
        domain: type, providerIds, updatedAt, revision, played: progress.played, positionSeconds: progress.positionSeconds,
        durationSeconds: progress.durationSeconds }, route.target);
      flushWatchQueue();
    },
    async downloadSource(slotId: string, itemId: string, versionId: string, mediaSourceId?: string) {
      const { slot, session } = requirePlayable(slotId);
      if (!slot.userId || !isPersonalMediaSlot(slot) || !slot.capabilities.includes('offlineDownload') || !session.downloadSource) {
        throw new Error('forbidden');
      }
      const fields = session.downloadRangeHeaders;
      if (fields !== undefined && !validMediaRangeHeaders(fields)) throw new Error('response');
      return readOffline(slotId, async () => {
        const { url, headers } = await session.downloadSource!(itemId, versionId, mediaSourceId);
        return { url, headers, ...(fields && { rangeHeaders: fields }) };
      });
    },

    async openDownload(slotId: string, itemId: string, versionId: string, request: SourceDownloadRequest) {
      const { slot, session } = requirePlayable(slotId);
      if (!slot.userId || !isPersonalMediaSlot(slot) || !slot.capabilities.includes('offlineDownload') || !session.openDownload) {
        throw new Error('forbidden');
      }
      const fields = session.downloadRangeHeaders;
      if (fields !== undefined && !validMediaRangeHeaders(fields)) throw new Error('response');
      return readOffline(slotId, async () => {
        request.signal.throwIfAborted();
        const response = await session.openDownload!(itemId, versionId, request);
        if (response.ok && !unfilteredMedia(response.headers, fields)) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error('response');
        }
        return response;
      }, response => { void response.body?.cancel().catch(() => undefined); });
    },

    async photo(slotId: string, id: string) {
      const { session, slot } = requirePlayable(slotId);
      if (!isPersonalMediaSlot(slot)) throw new Error('unsupported');
      return withPersonalAccess(slotId, 'online', async () => {
        if (typeof session.photo !== 'function') throw new Error('unsupported');
        const entry = await session.photo(id);
        if (entry?.kind !== 'photo' || entry.id !== id) throw new Error('response');
        return entry;
      });
    },

    async browsePhotos(search: string, offset: number, slotId: string, albumId?: string, owner?: AbortSignal): Promise<SourcePhotoPage> {
      const { session, slot } = requirePlayable(slotId);
      if (!isPersonalMediaSlot(slot) || !slot.capabilities.includes('photos') || typeof session.browsePhotos !== 'function')
        throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browsePhotos!(search, offset, albumId, signal));
    },

    async browseArtists(search: string, offset: number, slotId: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!session.browseArtists) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseArtists!(search, offset, signal));
    },

    async browseMusicGenres(search: string, offset: number, slotId: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!runtimes.get(slotId)?.slot.capabilities.includes('musicGenres') || !session.browseMusicGenres) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseMusicGenres!(search, offset, signal));
    },
    async browseGenreTracks(genreId: string, search: string, offset: number, slotId: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!runtimes.get(slotId)?.slot.capabilities.includes('musicGenres') || !session.browseGenreTracks) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseGenreTracks!(genreId, search, offset, signal));
    },
    async browseAlbums(search: string, offset: number, slotId: string, artistId?: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!session.browseAlbums) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseAlbums!(search, offset, artistId, signal));
    },

    async browseAudiobooks(search: string, offset: number, slotId: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!runtimes.get(slotId)?.slot.capabilities.includes('audiobooks') || !session.browseAudiobooks) throw Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseAudiobooks!(search, offset, signal));
    },
    async browseTracks(search: string, offset: number, slotId: string, artistId?: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!session.browseTracks) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.browseTracks!(search, offset, artistId, signal));
    },

    async albumTracks(albumId: string, slotId: string, owner?: AbortSignal) {
      const session = musicSession(slotId);
      if (!session.albumTracks) throw new Error('unsupported');
      return readLibraryPage(slotId, 'online', owner, signal => session.albumTracks!(albumId, signal));
    },

    async instantMix(seedId: string, slotId: string, owner?: AbortSignal): Promise<readonly SourceTrackEntry[]> {
      owner?.throwIfAborted();
      const session = musicSession(slotId);
      if (!runtimes.get(slotId)?.slot.capabilities.includes('instantMix') || !session.instantMix) throw new Error('unsupported');
      const tracks = await readLibraryPage(slotId, 'online', owner, signal => session.instantMix!(seedId, signal));
      if (!Array.isArray(tracks) || tracks.length > 200 || tracks.some(track =>
        !track || typeof track.id !== 'string' || !track.id.trim() || typeof track.title !== 'string' || !track.title.trim()
        || !Number.isFinite(track.duration) || track.duration < 0 || !Number.isFinite(track.position) || track.position < 0
        || track.isAudiobook)) throw new Error('response');
      return tracks;
    },

    async lyrics(trackId: string, slotId: string, mediaSourceId?: string) {
      const session = musicSession(slotId);
      if (!session.lyrics) return [];
      return withPersonalAccess(slotId, 'online', () => session.lyrics!(trackId, mediaSourceId));
    },

    async loadMusicQueue(): Promise<SavedMusicQueue> {
      const read = queueReader();
      await queueWrites;
      return read(await storedQueue());
    },

    saveMusicQueue(queue: SavedMusicQueue) {
      const read = queueReader();
      return changeStoredQueue(async () => writeQueue(await read(queue)));
    },

    async prepareTrack(trackId: string, profiles: readonly SourceDirectAudioProfile[], slotId: string,
      options: import('@mediamanager/plugin-sdk').SourceTrackOptions & { prefetch?: boolean } = { positionMs: 0 }): Promise<LibraryStream> {
      const session = musicSession(slotId);
      if (!session.prepareTrack || !session.update || options.prefetch && !session.prepareNextTrack) throw new Error('unsupported');
      const { positionMs, mediaSourceId, qualityId, trackDurationMs } = options;
      if (!playbackMilliseconds(positionMs) ||
        (trackDurationMs !== undefined && (!playbackMilliseconds(trackDurationMs) || trackDurationMs === 0)))
        throw new Error('request');
      if (mediaSourceId === '' || options.prefetch && (positionMs !== 0 || qualityId)) throw Error('request');
      return preparePlayback(slotId, session, positionMs / 1000, async tier => {
        if (options.prefetch) return session.prepareNextTrack!(trackId, profiles, {
          positionMs: 0, trackDurationMs, ...mediaSourceId && { mediaSourceId }, preferredTier: tier,
        });
        if (qualityId && session.selectQuality) return session.selectQuality(qualityId, positionMs, {
          itemId: trackId, trackDurationMs, audioProfiles: profiles, supported: profiles.map(profile => profile.contentType),
          useDecoder: false, options: { mediaSourceId },
        });
        return session.prepareTrack!(trackId, profiles, { positionMs, ...trackDurationMs && { trackDurationMs },
          ...mediaSourceId && { mediaSourceId }, ...qualityId && { qualityId }, ...tier && { preferredTier: tier } });
      }, { tier: 'Music', preferredTier: options.preferredTier, qualityId, music: true, musicEdition: mediaSourceId });
    },

    async reportBookProgress(itemId: string, progress: SourceBookProgressInput, slotId: string, readingId: string) {
      const synced = await withBook(slotId, readingId, itemId, async (session, signal, format) => {
        if (!session.reportBookProgress) throw new Error('forbidden');
        checkBookProgress(progress, format);
        try { await session.reportBookProgress(itemId, progress, signal); return true; }
        catch (reason) {
          if (signal.aborted) throw Error('forbidden');
          if (reason instanceof Error && ['forbidden', 'unauthorized', 'unsupported', 'response'].includes(reason.message)) throw reason;
          return false;
        }
      });
      // Check the grant again before touching the recovery copy. A failed
      // completion must leave the mark-as-read action available.
      await withBook(slotId, readingId, itemId, (_session, _signal, format) => {
        const store = bookStore(itemId, slotId);
        return synced ? store.clear() : store.write({ ...progress, finished: false }, format);
      });
      if (!synced) throw new Error('reader-local');
    },

    async setProfileLock(slotId: string, pin: string | null) {
      const runtime = runtimes.get(slotId);
      if (!runtime?.slot.capabilities.includes('profileLock')) throw new Error('forbidden');
      const status = pin === null ? 'accepted' : await runtime.session.verifyProfilePin!(pin);
      if (runtimes.get(slotId) !== runtime || disconnecting.has(slotId) || closed) throw new Error('unavailable');
      if (status !== 'accepted') return status;
      const revision = lockRevision;
      await runtime.session.setProfileLock!(pin !== null);
      if (runtimes.get(slotId) !== runtime) throw new Error('unavailable');
      if (pin === null) protectedSlots.delete(slotId);
      else if (lockRevision !== revision) await suspendProfile(runtime);
      else protectedSlots.add(slotId);
      return status;
    },

    async unlockProfile(slotId: string, pin: string) {
      const runtime = locked.get(slotId);
      if (!runtime) throw new Error('forbidden');
      if (starting.has(slotId)) throw new Error('unavailable');
      const revision = lockRevision;
      const { pluginId, address, deviceId } = runtime.slot;
      const plugin = pluginMap.get(pluginId);
      let candidate: SourceSession | undefined, signal: AbortSignal | undefined;
      const current = () => revision === lockRevision && locked.get(slotId) === runtime && !closed
        && !signal?.aborted && !disconnecting.has(slotId) && !disabling.has(pluginId) && visibleSlot(runtime.slot);
      try {
        let slot = runtime.slot;
        if (runtime.session.reviewAccess && plugin?.restore) {
          // A locked profile has no socket. Verify its PIN on the current
          // session, keeping both the session and new grants private until accepted.
          const context = contextFor(pluginId, slotId, deviceId, address, runtime.slot);
          signal = context.signal;
          candidate = await plugin.restore(context);
          if (!current()) throw new Error('unavailable');
          const refreshed = restoredSlot(runtime.slot, plugin, candidate);
          if (!refreshed || candidate.accountKind !== 'user' || candidate.address !== address) throw new Error('identity-mismatch');
          slot = refreshed;
        }
        const status = await (candidate ?? runtime.session).verifyProfilePin!(pin);
        const order = mediaStore ? await mediaStore.listConnectionSlots('enabled') : savedSlots();
        if (!current() || !order.some(saved => sameConnection(saved, slot) && visibleSlot(saved))) throw new Error('unavailable');
        if (status !== 'accepted') return status;
        if (candidate && mediaStore && !await mediaStore.confirmConnection(slot, slot !== runtime.slot)) throw new Error('unavailable');
        if (!current()) throw new Error('unavailable');
        locked.delete(slotId);
        const session = candidate ?? runtime.session;
        candidate = undefined;
        runtimes.set(slotId, session === runtime.session ? runtime : { session, slot: grantSlot(runtime.slot, slot) });
        syncPriority(order);
        activeSlotId ??= slotId;
        flushWatchQueue();
        if (session !== runtime.session) {
          try { await runtime.session.dispose?.(); } catch { /* The new session already owns the account. */ }
        }
        return status;
      } finally {
        if (signal && starting.get(slotId)?.controller.signal === signal) starting.delete(slotId);
        if (candidate && candidate !== runtime.session) await candidate.dispose?.();
      }
    },

    async lockProfiles(except?: string) {
      lockRevision++;
      const targets = [...runtimes.values()].filter(({ slot }) => protectedSlots.has(slot.slotId) && slot.slotId !== except);
      await Promise.all(targets.map(suspendProfile));
    },

    async selectSlot(slotId: string): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      if (!runtimes.has(slotId)) throw new Error('unauthorized');
      if (runtimes.get(slotId)?.slot.isApiKeyAdmin) throw new Error('forbidden');
      await hub.lockProfiles(slotId);
      if (!runtimes.has(slotId)) throw new Error('unauthorized');
      await mediaStore?.setActiveSlot(slotId);
      activeSlotId = slotId;
      return { slots: orderedSlots(), activeSlotId };
    },

    async setServerAlias(slotId: string, alias: string): Promise<void> {
      const saved = (mediaStore ? await mediaStore.listConnectionSlots() : savedSlots()).find(slot => slot.slotId === slotId);
      if (!saved || !visibleSlot(saved) || closed || disconnecting.has(slotId)) throw new Error('unavailable');
      const current = runtimes.get(slotId) ?? locked.get(slotId);
      const names = savedConnectionName(saved, current?.session, alias);
      if (mediaStore && !await mediaStore.setConnectionName(slotId, names.serverName, names.reportedServerName)) {
        throw new Error('unavailable');
      }
      if (current) current.slot = { ...current.slot, ...names };
    },

    async moveSlot(slotId: string, delta: -1 | 1): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      const index = priorityOrder.indexOf(slotId);
      const next = index + delta;
      if (index >= 0 && next >= 0 && next < priorityOrder.length) {
        const neighbor = priorityOrder[next]!;
        if (mediaStore) {
          await mediaStore.swapConnectionPriorities(slotId, neighbor);
          syncPriority(await mediaStore.listConnectionSlots());
        } else {
          priorityOrder[index] = neighbor;
          priorityOrder[next] = slotId;
        }
      }
      return { slots: orderedSlots(), activeSlotId };
    },

    async removeSlot(slotId: string): Promise<{ slots: ConnectionSlot[]; activeSlotId?: string }> {
      await disconnectSlotInternal(slotId);
      return { slots: orderedSlots(), activeSlotId };
    },

    async signOut(): Promise<void> {
      releaseGeneration++;
      cancelTuning();
      for (const id of adminAccess.keys()) revokeAdmin(id);
      for (const start of starting.values()) start.controller.abort();
      await assistance.cancelAll();
      await Promise.all(Array.from(pendingDeviceSignIns.keys(), cancelDeviceSignIn));
      const slots = mediaStore ? await mediaStore.listConnectionSlots() : savedSlots();
      const results = await Promise.allSettled(slots.map(slot => disconnectSlotInternal(slot.slotId)));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    },

    async browse(search: string, offset: number, resumeOnly = false, slotId?: string, signal?: AbortSignal): Promise<LibraryPage> {
      const runtime = requirePlayable(slotId);
      if (resumeOnly && !isPersonalMediaSlot(runtime.slot)) throw new Error('forbidden');
      return catalogPage(runtime, 'movie', search, offset, resumeOnly, undefined, undefined, signal);
    },

    async browseSeries(search: string, offset: number, slotId?: string, signal?: AbortSignal): Promise<LibrarySeriesPage> {
      const runtime = requirePlayable(slotId);
      return catalogPage(runtime, 'series', search, offset, false, undefined, undefined, signal);
    },

    async seriesSeasons(seriesId: string, slotId?: string, selection?: VideoSelection, owner?: AbortSignal): Promise<LibrarySeries> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.seriesSeasons) throw new Error('unsupported');
      checkSelection(runtime, 'series', seriesId, selection);
      const cachedAt = Date.now();
      const show = await readLibraryPage(runtime.slot.slotId, 'online', owner, signal => runtime.session.seriesSeasons!(seriesId, signal));
      if (requirePlayable(slotId) !== runtime) throw new Error('configuration-changed');
      if (selection) await confirmVideo(runtime, selection, show, cachedAt);
      return { ...show, slotId: runtime.slot.slotId, ...!runtime.session.setPlayed && { canSetPlayed: false } };
    },

    async missingEpisodes(slotId: string, seriesId: string, query: import('@mediamanager/plugin-sdk').SourceMissingEpisodeQuery,
      owner?: AbortSignal) {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.missingEpisodes) throw Error('unsupported');
      const page = await readLibraryPage(slotId, 'online', owner, signal => runtime.session.missingEpisodes!(seriesId, query, signal));
      if (requirePlayable(slotId) !== runtime) throw Error('configuration-changed');
      if (!page || !Array.isArray(page.entries) || page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= query.offset))
        throw Error('response');
      return page;
    },

    async seasonEpisodes(seriesId: string, seasonId?: string, slotId?: string, owner?: AbortSignal): Promise<readonly LibraryEpisode[]> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.seasonEpisodes) throw new Error('unsupported');
      const entries = await readLibraryPage(runtime.slot.slotId, 'online', owner,
        signal => runtime.session.seasonEpisodes!(seriesId, seasonId, undefined, signal));
      if (requirePlayable(slotId) !== runtime) throw new Error('configuration-changed');
      return entries;
    },

    async nextUp(offset: number, slotId?: string, owner?: AbortSignal): Promise<LibraryNextUpPage> {
      const runtime = requirePlayable(slotId);
      if (!isPersonalMediaSlot(runtime.slot)) throw new Error('forbidden');
      if (!runtime.session.nextUp) throw new Error('unsupported');
      const page = await readLibraryPage(runtime.slot.slotId, 'online', owner, signal => runtime.session.nextUp!(offset, signal));
      if (requirePlayable(slotId) !== runtime) throw new Error('configuration-changed');
      return page;
    },

    async videoExtras(slotId: string, id: string, kind: SourceVideoExtra, offset = 0, filter?: SourceVideoFilter, owner?: AbortSignal) {
      const credits = kind === 'filmography' && (filter === 'movie' || filter === 'series') ||
        (kind === 'genre' || kind === 'studio') && filter && typeof filter === 'object' && 'domain' in filter &&
        (filter.domain === 'movie' || filter.domain === 'series') && !!filter.id;
      const discovery = credits && runtimes.get(slotId)?.slot.playable === false;
      const runtime = discovery ? runtimes.get(slotId) : requirePlayable(slotId);
      if (!runtime || (discovery && (!runtime.slot.enabled || runtime.slot.isApiKeyAdmin))) throw new Error('forbidden');
      if (!runtime.session.videoExtras) throw new Error('unsupported');
      const result = await readLibraryPage(slotId, 'catalog', owner, signal => runtime.session.videoExtras!(id, kind, offset, filter, signal));
      if (runtimes.get(runtime.slot.slotId) !== runtime || (discovery && !runtime.slot.enabled)) throw new Error('configuration-changed');
      return result;
    },

    async browseFiles(slotId: string, target?: DirectoryTarget): Promise<MediaDirectory> {
      return withPersonalAccess(slotId, 'online', () => directories.browse(fileProvider(slotId), slotId, target));
    },

    async openFileVideo(slotId: string, revision: string, index: number): Promise<LibraryMovie> {
      return withPersonalAccess(slotId, 'online', () => directories.select(fileProvider(slotId), slotId, revision, index, async id => {
        const movie = await hub.details(id, undefined, slotId);
        if (movie.id !== id || movie.slotId !== slotId) throw Error('configuration-changed');
        return movie;
      }));
    },

    async closeFiles(slotId: string) { directories.revoke(slotId); },

    async details(id: string, selectedVersionId?: string, slotId?: string, revealSpoilers = false, selection?: VideoSelection,
      owner?: AbortSignal): Promise<LibraryMovie> {
      const runtime = requirePlayable(slotId);
      if (!runtime.session.details) throw new Error('unsupported');
      checkSelection(runtime, 'movie', id, selection);
      const cachedAt = Date.now();
      const movie = await readLibraryPage(runtime.slot.slotId, 'online', owner, async signal => {
        const detail = await runtime.session.details!(id, selectedVersionId, revealSpoilers, signal);
        signal.throwIfAborted();
        if (selection && (detail.type !== 'movie' || detail.id !== id)) throw new Error('response');
        const versions = await Promise.all(detail.versions.map(async version => {
          if (detail.growingRecording) return { ...version, position: 0, positionKnown: true, downloadable: false };
          const saved = await mediaStore?.getWatchProgress(runtime.slot.slotId, id, version.id);
          if (!saved || saved.synced) return version;
          const finished = saved.played && saved.durationSeconds > 0 && saved.positionSeconds >= saved.durationSeconds - 0.1;
          return { ...version, positionKnown: true, position: finished ? 0 : saved.positionSeconds };
        }));
        const active = versions.find(version => version.id === detail.versionId);
        if (requirePlayable(slotId) !== runtime) throw new Error('configuration-changed');
        return { ...detail, versions, positionKnown: active?.positionKnown, position: active?.position ?? detail.position, slotId: runtime.slot.slotId,
          ...(!runtime.session.setPlayed || detail.growingRecording) && { canSetPlayed: false },
          ...(runtime.session.readDanmakuSidecar && detail.danmakuSidecars?.length !== 0 && { canReadDanmakuSidecar: true }) };
      });
      if (selection) await confirmVideo(runtime, selection, movie, cachedAt);
      return movie;
    },

    async readDanmakuSidecar(slotId: string, itemId: string, signal?: AbortSignal) {
      const { session } = requirePlayable(slotId);
      if (!session.readDanmakuSidecar) throw new Error('unsupported');
      return withPersonalAccess(slotId, 'online', () => session.readDanmakuSidecar!(itemId, signal));
    },

    async watchSyncDestinations(): Promise<readonly WatchSyncDestination[]> {
      if (!mediaStore) return [];
      const routes = await watchRoutes();
      return orderedSlots().filter(isPersonalMediaSlot).flatMap(origin => {
        const candidates = routes.candidates(origin);
        return candidates.length ? [{ originSlotId: origin.slotId,
          targetSlotId: routes.destination(origin, true)?.slotId ?? null,
          candidates: candidates.map(slot => ({ slotId: slot.slotId, label: slotLabel(slot),
            ...!routes.online(slot) && { unavailable: true } })) }] : [];
      });
    },

    async setWatchSyncDestination(originSlotId: string, targetSlotId: string | null) {
      const routes = await watchRoutes();
      const { slot } = requirePlayable(originSlotId);
      if (!mediaStore || !isPersonalMediaSlot(slot)
        || (targetSlotId !== null && !routes.candidates(slot).some(candidate => candidate.slotId === targetSlotId && routes.online(candidate)))) {
        throw new Error('forbidden');
      }
      await mediaStore.setWatchSyncDestination(originSlotId, targetSlotId);
      flushWatchQueue();
      return hub.watchSyncDestinations();
    },

    flushWatchQueue,

    async listWatchStates(movie: LibraryMovie, offset = 0, expectedTarget?: string): Promise<LibraryWatchStates> {
      const owner = requirePlayable(movie.slotId);
      const { slot, grantEpoch } = owner, generation = releaseGeneration;
      const providerIds = normalizeProviderIds(movie.providerIds);
      if (!isPersonalMediaSlot(slot) || !(providerIds.tmdb || providerIds.imdb || providerIds.tvdb)) throw new Error('forbidden');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('response');
      const target = (await watchRoutes()).history(slot);
      if (expectedTarget !== undefined && expectedTarget !== target?.slotId) throw new Error('configuration-changed');
      const receiver = target && runtimes.get(target.slotId);
      const list = receiver?.session.listCrossSourceWatchStates;
      if (!target || !receiver || !list) throw new Error('unsupported');
      const receiverEpoch = receiver.grantEpoch;
      const live = () => generation === releaseGeneration && runtimes.get(slot.slotId) === owner && owner.grantEpoch === grantEpoch
        && runtimes.get(target.slotId) === receiver && receiver.grantEpoch === receiverEpoch;
      if (!live()) throw new Error('configuration-changed');
      const page = await list(movie.type, providerIds, offset);
      if (page.next != null && (!Number.isSafeInteger(page.next) || page.next <= offset)) throw new Error('response');
      // The response can arrive after a lock, a sign-out in another window,
      // or a new selection. Check before querying any source for edition names.
      const recheck = async () => {
        const routes = await watchRoutes(), current = routes.history(slot);
        if (!live() || !current || !sameWatchAccount(current, target)) throw new Error('configuration-changed');
        return routes;
      };
      const routes = await recheck();
      const slots = orderedSlots().filter(routes.authorized);
      const used = new Map<SlotRuntime, number | undefined>();
      const cache = new Map<string, readonly SourceVideoDetail['versions'][number][]>();
      const entries: LibraryWatchStates['entries'][number][] = [];
      for (const entry of page.entries) {
        if (entry.domain !== movie.type || !providerIdsCompatible(providerIds, normalizeProviderIds(entry.providerIds))) continue;
        const origin = slots.find(slot => slot.serverId === entry.originServerId && slot.userId === entry.originProfileId);
        const runtime = origin && runtimes.get(origin.slotId);
        if (origin && (!runtime || runtime.slot !== origin)) throw new Error('configuration-changed');
        if (runtime && !used.has(runtime)) used.set(runtime, runtime.grantEpoch);
        const key = JSON.stringify([origin?.slotId, entry.originItemId]);
        let versions = cache.get(key);
        if (!versions && origin) {
          if (origin.slotId === movie.slotId && entry.originItemId === movie.id) versions = movie.versions;
          else {
            if (!live() || !runtime || runtime.grantEpoch !== used.get(runtime)) throw new Error('configuration-changed');
            const read = runtime.session.details;
            const item = await read?.(entry.originItemId).catch(() => undefined);
            versions = item && item.type === movie.type && providerIdsCompatible(providerIds, normalizeProviderIds(item.providerIds))
              ? item.versions : [];
          }
          cache.set(key, versions);
        }
        const edition = versions?.find(version => version.id === entry.editionKey);
        entries.push({ ...entry, sourceLabel: origin && runtimes.has(origin.slotId) ? slotLabel(origin) : undefined,
          editionLabel: edition?.name && edition.name !== entry.editionKey ? edition.name : undefined });
      }
      const final = await recheck();
      for (const [runtime, epoch] of used) {
        if (!final.authorized(runtime.slot) || runtimes.get(runtime.slot.slotId) !== runtime || runtime.grantEpoch !== epoch)
          throw new Error('configuration-changed');
      }
      return { next: page.next, entries };
    },

    async setFavorite(movie: LibraryMovie, favorite: boolean): Promise<LibraryMovie> {
      await changeFavorite(movie.slotId, movie, favorite);
      return { ...movie, favorite };
    },

    async prepare(
      itemId: string,
      position: number,
      supported: readonly string[],
      useDecoder = false,
      options?: WatchOptions,
    ): Promise<LibraryStream> {
      const { slotId, watchItem, qualityId, preferredTier, ...streamOptions } = options ?? {};
      const runtime = requirePlayable(slotId);
      const session = runtime.session;
      if (!session.prepare) throw new Error('unsupported');
      if (!playbackSeconds(position)) throw Error('request');
      return preparePlayback(runtime.slot.slotId, session, position, async tier => {
        if (qualityId && session.selectQuality) return session.selectQuality(qualityId, position * 1000, {
          itemId, supported, useDecoder, options: streamOptions,
        });
        return session.prepare!(itemId, position, supported, useDecoder, {
          ...streamOptions, ...qualityId && { qualityId }, ...tier && { preferredTier: tier },
        });
      }, {
        tier: 'Video', preferredTier, qualityId,
        watchFor: stream => !stream.isLive && !streamOptions.growingRecording && watchItem
          ? { ...watchItem, itemId, versionId: stream.mediaSourceId ?? streamOptions.mediaSourceId ?? itemId } : undefined,
      });
    },

    async refreshStream(id: string, deadline: number): Promise<LibraryStream> {
      const binding = playbackSessions.get(id);
      const lease = binding?.lease;
      if (!binding || !lease || binding.stopping || closed || disconnecting.has(binding.slotId)
        || lease.stream.expiresAtMs !== deadline || Date.now() >= deadline) throw new Error('request');
      if (lease.pending) return lease.pending;
      const { slotId } = binding;
      const previous = lease.stream;
      const ticket = binding.windowTicket;
      const session = runtimes.get(slotId)?.session;
      if (!session?.refreshStream || !binding.sourceSessionId) throw new Error('unsupported');
      const grant = personalGrant(slotId, 'online');
      // A separate window renewal can finish while the provider refreshes
      // the entire stream. Retry from that newer grant on the next attempt.
      const current = () => grant.current() && !binding.stopping && !binding.access?.signal.aborted
        && binding.windowTicket === ticket && playbackSessions.get(id) === binding && Date.now() < deadline;
      const pending = (async () => {
        await grant.verify();
        if (!current()) throw new Error('request');
        const next = usableWindowRoute(session, await session.refreshStream!(binding.sourceSessionId!));
        if (!current()) throw new Error('request');
        await grant.verify();
        if (!current() || next.id !== binding.sourceSessionId || !currentStream(next) || !sameDecoderFiles(previous, next)
          || !sameRangeContract(previous, next, ticket)
          || next.expiresAtMs === undefined || next.expiresAtMs <= deadline
          || next.mediaSourceId !== previous.mediaSourceId || next.selectedQualityId !== previous.selectedQualityId
          || next.audioIndex !== previous.audioIndex || next.playMethod !== previous.playMethod
          || !!next.separateVideo !== !!previous.separateVideo
          || previous.separateVideo?.some(old => !next.separateVideo?.some(video => video.qualityId === old.qualityId))
          || !!next.protectedContent !== !!previous.protectedContent || !!(next.isLive ?? previous.isLive) !== !!previous.isLive)
          throw new Error('request');
        lease.stream = { ...next, isLive: previous.isLive };
        binding.expiresAtMs = next.expiresAtMs;
        if (ticket && next.matroskaWindows) binding.windowTicket = { ...ticket, active: { ...next.matroskaWindows } };
        const renewed = publishedStream({ ...lease.stream, selectedQualityId: lease.selectedQualityId }, id, slotId, true);
        return lease.preferredTier ? { ...renewed, preferredTier: lease.preferredTier } : renewed;
      })();
      negotiating.set(pending, { slotId });
      lease.pending = pending.finally(() => { negotiating.delete(pending); lease.pending = undefined; });
      return lease.pending;
    },

    async liveMedia(id: string): Promise<import('@mediamanager/plugin-sdk').SourceLiveMedia | undefined> {
      const binding = playbackSessions.get(id);
      if (!binding?.liveInput || !binding.sourceSessionId || binding.stopping) return;
      const session = liveSession(binding.slotId);
      if (!session.liveMedia) return;
      const valid = () => !closed && !binding.stopping && !binding.access?.signal.aborted && playbackSessions.get(id) === binding
        && !disconnecting.has(binding.slotId) && runtimes.get(binding.slotId)?.session === session
        && (binding.expiresAtMs === undefined || Date.now() < binding.expiresAtMs);
      if (!valid()) return;
      const media = await withPersonalAccess(binding.slotId, 'online', async () => valid()
        ? session.liveMedia!(binding.sourceSessionId!) : undefined);
      if (!valid() || !media) return;
      if (!Array.isArray(media.tracks)) throw Error('response');
      const name = (value?: string) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
      const positive = (value?: number) => value && value > 0 && Number.isSafeInteger(value) ? value : undefined;
      return { videoCodec: name(media.videoCodec), width: positive(media.width), height: positive(media.height),
        tracks: media.tracks.flatMap(track => {
          if (!track || !Number.isSafeInteger(track.index) || track.index < 0
            || track.kind !== 'audio' && track.kind !== 'subtitle') return [];
          return [{ kind: track.kind, index: track.index, language: name(track.language), title: name(track.title),
            codec: name(track.codec), channels: positive(track.channels), channelLayout: name(track.channelLayout),
            forced: track.forced === true, default: track.default === true, hearingImpaired: track.hearingImpaired === true }];
        }) };
    },
    async subtitleFonts(id: string): Promise<readonly SourceSubtitleFont[]> {
      const binding = playbackSessions.get(id);
      // Only a regular video binding owns a subtitle catalog. An empty
      // catalog is valid when the decoder discovers the tracks itself.
      if (!binding?.sourceSessionId || !binding.subtitles) return [];
      const runtime = runtimes.get(binding.slotId), session = runtime?.session, address = runtime?.slot.address;
      if (!address || !session?.subtitleFonts) return [];
      const expiry = binding.expiresAtMs;
      const current = () => !closed && !binding.stopping && !binding.access?.signal.aborted && playbackSessions.get(id) === binding
        && !disconnecting.has(binding.slotId) && runtimes.get(binding.slotId)?.session === session
        && binding.expiresAtMs === expiry && (expiry === undefined || Date.now() < expiry);
      if (!current()) return [];
      const descriptors = await withPersonalAccess<readonly SourceSubtitleFont[]>(binding.slotId, 'online', async () => current()
        ? session.subtitleFonts!(binding.sourceSessionId!) : []);
      if (!current() || !Array.isArray(descriptors)) return [];
      return descriptors.flatMap<SourceSubtitleFont>(entry => {
        const url = scopedMediaLink(address, entry?.url);
        if (!url || (entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size <= 0))) return [];
        if (entry.attachment === true) {
          const name = entry.fileName;
          const fileName = typeof name === 'string' && name.length <= 512 && !/[/\\\u0000-\u001f\u007f]/.test(name) ? name : undefined;
          return [{ url, attachment: true, ...(fileName && { fileName }),
            ...(entry.size !== undefined && { size: entry.size }) }];
        }
        return (entry.attachment === undefined || entry.attachment === false) && entry.size !== undefined ? [{ url, size: entry.size }] : [];
      });
    },

    async renewMatroskaWindows(id: string) {
      const binding = playbackSessions.get(id);
      if (!binding?.sourceSessionId || !binding.windowTicket || closed || binding.stopping || disconnecting.has(binding.slotId)) return;
      const session = runtimes.get(binding.slotId)?.session;
      if (!session?.renewMatroskaWindows) return;
      const ticket = binding.windowTicket;
      const current = () => !closed && !binding.stopping && !binding.access?.signal.aborted
        && binding.windowTicket === ticket && playbackSessions.get(id) === binding
        && (binding.expiresAtMs === undefined || binding.expiresAtMs > Date.now());
      if (!current()) return;
      const descriptor = await withPersonalAccess(binding.slotId, 'online', async () => current()
        ? session.renewMatroskaWindows!(binding.sourceSessionId!, ticket.initialEndpoint) : undefined);
      if (!current()) return;
      if (!validMatroskaWindows(descriptor, ticket.active)) {
        // A failed check also invalidates any older outstanding reply.
        // A later read can ask the source to verify approval again.
        binding.windowTicket = { ...ticket };
        return;
      }
      // Reusing a valid ticket on each read must not interrupt a concurrent
      // stream refresh. A rotation invalidates any older outstanding result.
      if (descriptor.endpoint !== ticket.active.endpoint || descriptor.expiresAtMs !== ticket.active.expiresAtMs)
        binding.windowTicket = { ...ticket, active: { ...descriptor } };
      return descriptor;
    },

    async subtitlePair(id: string, value?: SubtitlePair | null): Promise<SubtitlePair | undefined> {
      const binding = playbackSessions.get(id);
      if (!binding?.watch || !binding.subtitles || binding.stopping || binding.access?.signal.aborted) return;
      const { slotId, subtitles, watch } = binding;
      const { slot } = requirePlayable(slotId);
      const storage = mediaStore?.scopedPluginStorage(slot.pluginId, slotId, true, slot.loginRevision ?? 0)
        ?? createScopedStorage(storageBackend, slot.pluginId, slotId);
      const persist = subtitlePairStore(storage, [slot.serverId, slot.userId, watch.itemId, watch.versionId], subtitles);
      return withPersonalAccess(slotId, 'online', async () => {
        if (playbackSessions.get(id) !== binding || binding.stopping) return;
        return persist(value);
      });
    },

    async refreshPlaybackSettings(slotId: string) {
      const runtime = runtimes.get(slotId);
      if (!runtime?.session.refreshPlaybackSettings || !isPersonalMediaSlot(runtime.slot)
        || !runtime.slot.capabilities.includes('playback')) return;
      await withPersonalAccess(slotId, 'online', () => runtime.session.refreshPlaybackSettings!());
    },

    async matroskaProxyBase(slotId: string, value?: string | null) {
      const runtime = requirePlayable(slotId);
      const { slot, session } = runtime;
      if (!isPersonalMediaSlot(slot) || !slot.capabilities.includes('externalMatroskaProxy') || !session.matroskaProxyBase) throw Error('forbidden');
      const change = () => withPersonalAccess(slotId, 'online', () => session.matroskaProxyBase!(value));
      if (value === undefined) return change();
      const updating = runtime.proxySelection = { approved: false };
      for (const binding of playbackSessions.values()) {
        if (binding.slotId !== slotId || !binding.windowTicket) continue;
        binding.windowTicket = undefined;
        if (binding.lease) binding.lease.stream = { ...binding.lease.stream, matroskaWindows: undefined };
      }
      const saved = await change();
      if (runtime.proxySelection === updating && value !== null && saved) runtime.proxySelection = { approved: true };
      return saved;
    },

    async update(
      id: string,
      event: 'opening' | 'start' | 'progress' | 'stop',
      position: number,
      paused: boolean,
      tracks?: { audio?: number; subtitle?: number },
      ended = false,
      duration?: number,
      output?: import('@mediamanager/plugin-sdk').SourcePlaybackReport,
    ): Promise<void> {
      const binding = playbackSessions.get(id);
      if (binding?.stopping) return binding.stopping;
      if (event === 'opening') {
        if (!binding?.sourceSessionId) throw new Error('request');
        await liveSession(binding.slotId).beginLiveStreamRead?.(binding.sourceSessionId);
        return;
      }
      if (!binding) return;
      const runtime = runtimes.get(binding.slotId);
      if (!runtime || !runtime.slot.playable) return;
      // Enforce single-stream reporting boundary: report ONLY to the active stream's owning slot.
      if (!canReportPlaybackToSlot(binding.slotId, runtime.slot)) return;
      if (!playbackSeconds(position)) {
        if (event !== 'stop') throw Error('request');
        // A decoder may lose its clock during teardown. Release the session
        // with the last known time without inferring completion.
        position = binding.position;
        ended = false;
      }
      binding.position = position;
      binding.paused = paused;
      if (duration !== undefined && duration > 0 && playbackSeconds(duration)) binding.duration = duration;
      if (tracks) binding.tracks = tracks;
      const updatedAt = Date.now();
      if (event === 'start') binding.startedAt = updatedAt;
      const data = binding.watch && binding.duration && !binding.watch.duration
        ? { ...binding.watch, duration: binding.duration } : binding.watch;
      const mutation = data && binding.startedAt !== undefined
        ? watchMutation(runtime.slot, data.itemId, data.versionId, data, position, ended || data.played === true, updatedAt)
        : undefined;
      const forward = event === 'stop' || event === 'progress' && updatedAt - (binding.lastForwardAt ?? 0) >= 30_000;
      const write = mutation && watchSync ? (async () => {
        const { revision } = await watchSync.recordProgress(mutation, () => watchTargets(runtime.slot, true), { forward, defer: true });
        if (forward && revision !== null) { binding.lastForwardAt = updatedAt; flushWatchQueue(); }
        return revision;
      })() : undefined;
      const report = (async () => {
        const complete = event === 'stop' && ended;
        const completion: [ended?: boolean, duration?: number, output?: import('@mediamanager/plugin-sdk').SourcePlaybackReport] = output
          ? [complete, binding.duration, { volume: output.volume, muted: output.muted, ...output.queue && {
            queue: { index: output.queue.index, repeat: output.queue.repeat, shuffled: output.queue.shuffled,
              entries: output.queue.entries.map(({ itemId, queueId }) => ({ itemId, queueId })) },
          } }] : binding.duration
          ? [complete, binding.duration] : complete ? [true] : [];
        const [, revision] = await Promise.all([runtime.session.update?.(binding.sourceSessionId ?? id, event, position, paused, tracks, ...completion), write]);
        if (mutation && runtime.session.update && revision != null) {
          await mediaStore?.markWatchProgressSynced(runtime.slot.slotId, mutation.itemId, mutation.mediaSourceId, revision);
        }
      })();
      if (event === 'stop') binding.stopping = report.then(() => {
        playbackSessions.delete(id);
      }, error => {
        if (disabling.has(runtime.slot.pluginId)) binding.stopping = undefined;
        else playbackSessions.delete(id);
        throw error;
      });
      return binding.stopping ?? report;
    },

    async release(): Promise<void> {
      releaseGeneration++;
      cancelTuning();
      for (const review of accessReviews.values()) review.controller.abort();
      directories.clear();
      for (const id of adminAccess.keys()) revokeAdmin(id);
      for (const slotId of new Set([...readingGrants.keys(), ...pendingWrites.keys(), ...pendingSearches.keys(), ...transferTests.keys(),
        ...Array.from(playbackSessions.values(), binding => binding.slotId)])) revokePersonalAccess(slotId);
      for (const start of starting.values()) start.controller.abort();
      await assistance.cancelAll();
      await queueWrites;
      await Promise.all(Array.from(pendingDeviceSignIns.keys(), cancelDeviceSignIn));
      await stopPlayback();
    },

    /** Terminal shutdown preserves saved logins and drains any late playback allocation. */
    async close(): Promise<void> {
      closed = true;
      catalogListeners.clear();
      await hub.release();
      await Promise.allSettled([...negotiating.keys(), ...disconnecting.values()]);
      await Promise.all([...runtimes.values(), ...locked.values()].map(runtime => runtime.session.dispose?.()));
      locked.clear();
      protectedSlots.clear();
      for (const id of runtimes.keys()) removeRuntime(id);
    },

    async browseMerged(
      domain: 'movie' | 'series' | 'trending',
      search = '',
      browseOptions: { excludeUnreleased?: boolean; nowMs?: number; offset?: number; discoverySlotId?: string; cursor?: MergedBrowseCursor;
        refresh?: MergedBrowseResult['loaded'];
        discoveryOrder?: import('@mediamanager/plugin-sdk').SourceDiscoveryOrder } = {},
      signal?: AbortSignal,
    ): Promise<MergedBrowseResult> {
      const enabledRuntimes = priorityOrder
        .map(id => runtimes.get(id))
        .filter((runtime): runtime is SlotRuntime => Boolean(runtime && runtime.slot.enabled));
      if (!enabledRuntimes.length) throw new Error('unauthorized');
      // An explicitly selected discovery source supplies only its own cards.
      // Playback lookups remain deferred until a user opens a specific title.
      const { discoverySlotId } = browseOptions;
      const activeRuntimes = enabledRuntimes.filter(({ slot }) => !slot.isApiKeyAdmin && !isDirectoryOnly(slot) &&
        (discoverySlotId === undefined || !slot.playable && slot.slotId === discoverySlotId));
      if (discoverySlotId !== undefined && !activeRuntimes.length) throw new Error('unavailable');

      const discoveryOrder = activeRuntimes.every(runtime => !runtime.slot.playable) ? browseOptions.discoveryOrder : undefined;
      if (domain === 'trending' && (search || !discoveryOrder || !['day', 'week'].includes(discoveryOrder))) throw new Error('request');
      const access = catalogAccess(activeRuntimes, signal);
      await access.verify();
      access.check();
      const scope = JSON.stringify([domain, search, discoverySlotId, discoveryOrder, metadataLocale, lockRevision, catalogRevision, releaseGeneration,
        activeRuntimes.map(({ slot, session }) => [slot.slotId, session.catalogScope, session.playbackAllowed !== false])]);
      const previous = browseOptions.cursor?.scope === scope ? browseOptions.cursor.sources : undefined;
      const refresh = browseOptions.refresh?.scope === scope ? browseOptions.refresh.pages : undefined;
      const start = !browseOptions.cursor && typeof browseOptions.offset === 'number' && Number.isFinite(browseOptions.offset) && browseOptions.offset >= 0
        ? Math.floor(browseOptions.offset) : 0;
      const settled = await access.run(() => Promise.allSettled(activeRuntimes.map(async (runtime, index) => {
        const prior = previous?.[index];
        // A shorter source can gain a new page since it was last visited. Leave
        // it for explicit pagination even if another source needs more refreshes.
        if (prior && refresh && prior.pageCount >= (refresh[index] ?? 1)) return prior;
        // Only an explicit retry can revisit a failed request. Successful sources keep
        // both their existing cards and the cursor for their next normal page.
        if (prior && (browseOptions.cursor?.retryOnly ? prior.retryAt === undefined : prior.next === null)) return prior;
        const offset = prior?.retryAt ?? prior?.next ?? start;
        const entries = new Map<string, CatalogCandidate>();
        if (domain === 'movie' && !runtime.session.browseMovies || domain === 'series' && !runtime.session.browseSeries
          || domain === 'trending' && !runtime.session.browseTrending) {
          return { entries: [], next: null, failed: false, pageCount: 0 };
        }
        const append = (entry: CatalogCandidate) => entries.set(entry.domain + '/' + entry.itemId, entry);
        prior?.entries.forEach(append);
        const page = domain === 'trending'
          ? await runtime.session.browseTrending?.(discoveryOrder === 'week' ? 'week' : 'day', offset, metadataLocale, access.signal)
          : await catalogPage(runtime, domain, search, offset, false, discoveryOrder, access);
        if (!page) throw new Error('response');
        if (domain === 'trending') checkCatalogPage(page, offset, true);
        for (const entry of page.entries) {
          const type = domain === 'trending' ? 'domain' in entry && entry.domain : domain;
          if (type !== 'movie' && type !== 'series') throw new Error('response');
          if (domain === 'trending' && !catalogIdentity(entry, type, { readOnly: true })) continue;
          append(videoCandidate(entry, type, { ...runtime.slot, playbackAllowed: runtime.session.playbackAllowed }));
        }
        return { entries: [...entries.values()], next: page.next, failed: false, pageCount: (prior?.pageCount ?? 0) + 1 };
      })));

      await access.verify();
      access.check();
      const sources: MergedBrowseCursor['sources'] = settled.map((outcome, index) => {
        if (outcome.status === 'fulfilled') return outcome.value;
        const prior = previous?.[index];
        return { entries: prior?.entries ?? [], next: null, failed: true, retryAt: prior?.retryAt ?? prior?.next ?? start,
          pageCount: prior?.pageCount ?? 0 };
      });
      const warnings = sources.flatMap((source, i) => source.failed ? [activeRuntimes[i]!.slot.serverName] : []);
      const offsets = sources.flatMap(source => source.next === null ? [] : [source.next]);
      const nextOffset = offsets.length ? Math.min(...offsets) : null;
      const merged = mergeCatalogEntries(sources.flatMap(source => source.entries), {
        participatingSlotCount: activeRuntimes.length,
        hasPartialFailure: warnings.length > 0,
        hasMorePages: nextOffset !== null || start > 0,
      });
      const entries = merged.groups.map(group => videoGroup(group, priorityOrder, id => runtimes.get(id)?.slot,
        id => runtimes.get(id)?.session.catalogScope));

      // Ranked feeds and relevance search keep the provider's page order.
      const sorted = discoveryOrder && (discoveryOrder !== 'release' || search.trim()) ? entries : sortByLatestRelease(entries, {
        excludeUnreleased: browseOptions.excludeUnreleased ?? true,
        nowMs: browseOptions.nowMs,
        locale: collatorLocale,
      });
      const loaded = { scope, pages: sources.map(source => source.pageCount) };
      const refreshing = refresh?.some((count, i) => sources[i] && sources[i]!.next !== null && sources[i]!.pageCount < count);
      return { entries: sorted, totalCountKnown: merged.totalCountKnown, warnings, nextOffset, loaded, refreshing,
        ...sources.some(source => source.retryAt !== undefined) && { retryCursor: { scope, sources, retryOnly: true } },
        ...nextOffset !== null && { cursor: { scope, sources } } };
    },

    async discoveryEpisodes(slotId: string, seriesId: string, seasonId: string, owner?: AbortSignal): Promise<readonly LibraryEpisode[]> {
      const runtime = runtimes.get(slotId);
      if (!runtime || runtime.slot.playable || !runtime.slot.enabled || runtime.slot.isApiKeyAdmin) throw new Error('forbidden');
      if (!runtime.session.seasonEpisodes) throw new Error('unsupported');
      const episodes = await readLibraryPage(slotId, 'catalog', owner,
        signal => runtime.session.seasonEpisodes!(seriesId, seasonId, metadataLocale, signal));
      if (runtimes.get(slotId) !== runtime || !runtime.slot.enabled) throw new Error('configuration-changed');
      return episodes;
    },

    async resolveMergedEntry(entry: MergedCatalogEntry, signal?: AbortSignal): Promise<MergedCatalogEntry> {
      const discovery = entry.allSources.some(source => !source.playable && !source.restricted);
      // Cards can outlive a policy refresh. Keep a read-only edition for its
      // artwork, but never reuse its playback grant or a different catalog.
      const accounts = new Map<string, SlotRuntime>();
      const allSources = entry.allSources.map(({ restricted, ...source }): MergedSourceRef => {
        const account = runtimes.get(source.slotId);
        if (!account || !account.slot.enabled || account.slot.isApiKeyAdmin || account.slot.pluginId !== source.pluginId ||
          account.slot.playable !== (source.playable || !!restricted) || source.catalogScope !== account.session.catalogScope)
          throw new Error('unavailable');
        accounts.set(source.slotId, account);
        const denied = account.slot.playable && account.session.playbackAllowed === false;
        return { ...source, serverName: account.slot.serverName, username: account.slot.username,
          playable: account.slot.playable && !denied, ...denied && { restricted: true } };
      });
      const access = catalogAccess([...accounts.values()], signal);
      await access.verify();
      access.check();
      const ordered = priorityOrder.flatMap(id => allSources.filter(row => row.slotId === id));
      const playableSources = ordered.filter(row => row.playable);
      const target = playableSources[0] ?? ordered.find(row => !row.restricted) ?? ordered[0];
      if (!target) throw new Error('unavailable');
      entry = { ...entry, allSources, playableSources, playable: target.playable, metadataOnlyFallback: !target.playable && !target.restricted,
        targetSlotId: target.slotId, targetItemId: target.itemId,
        ...(target.slotId !== entry.targetSlotId || target.itemId !== entry.targetItemId) && { mediaCard: undefined } };
      // Scoped library and search results can change priority, but cannot
      // acquire another account through the discovery lookup.
      if (!discovery) return entry;
      const runtime = accounts.get(target.slotId)!;
      const read = runtime.slot.playable || entry.unavailableSources?.length && entry.discoveryDetail
        ? undefined : runtime.session.catalogDetails;
      if (read) {
        const detail = await access.run(() => read(entry.domain, entry.targetItemId, metadataLocale, access.signal));
        access.check();
        const ids = normalizeProviderIds(detail.providerIds);
        if (detail.id !== entry.targetItemId || Object.keys(ids).length && Object.keys(entry.providerIds).length &&
          !providerIdsCompatible(entry.providerIds, ids)) throw new Error('response');
        entry = { ...entry, discoveryDetail: detail, title: detail.title || entry.title, year: detail.year ?? entry.year,
          titleLanguage: detail.title ? detail.titleLanguage : entry.titleLanguage,
          overviewLanguage: detail.overview ? detail.overviewLanguage : entry.overviewLanguage,
          overview: detail.overview || entry.overview, posterUrl: detail.posterUrl ?? entry.posterUrl,
          premiereDate: detail.premiereDate ?? entry.premiereDate, latestEpisodeAiredAt: detail.latestEpisodeAiredAt ?? entry.latestEpisodeAiredAt,
          providerIds: { ...entry.providerIds, ...ids } };
      }
      const { matches, unavailable, ids } = await access.run(() => lookupSources(entry, access.signal));
      await access.verify();
      access.check();
      entry = { ...entry, providerIds: ids, unavailableSources: unavailable.length ? unavailable : undefined };
      const primary = matches[0];
      if (!primary) return entry;
      return { ...entry, playable: true, metadataOnlyFallback: false, targetSlotId: primary.slotId, targetItemId: primary.itemId,
        ...(primary.slotId !== entry.targetSlotId || primary.itemId !== entry.targetItemId) && { mediaCard: undefined },
        playableSources: matches, allSources: [...entry.allSources.filter(item => !item.playable &&
          !matches.some(source => source.slotId === item.slotId && source.itemId === item.itemId)), ...matches] };
    },

    async resolvePlayableSources(entry: DiscoveryLookup, signal?: AbortSignal): Promise<MergedSourceRef[]> {
      return (await lookupSources(entry, signal)).matches;
    },
  };
  return hub;
}
