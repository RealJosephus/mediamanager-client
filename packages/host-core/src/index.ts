import { connectionAddress } from './source-runtime.ts';
import { bindWebEngine, type HostWebEngine } from './web-engine.ts';
import {
  checkHostCapabilities, createMemoryBackend, createScopedStorage, validatePluginManifest,
  type CrossSourceWatchEvent, type DanmakuComment, type DanmakuFilterRule, type DanmakuFingerprint,
  type DanmakuMatch, type DanmakuPlugin, type HostCapability, type KeyValueBackend, type MediaDomain, type PluginManifest,
  type PluginSlot, type ProviderIds, type SourceAccountKind, type SourceDomainCapability, type SourcePlugin,
  type SourceEpisodeOrder, type SourceMediaCard, type SourcePluginConnectContext, type SourcePluginFieldValues, type SpatialDepthDescriptor,
  type SpatialDepthPlugin, type StreamDeliveryMode, type VideoMaskDescriptor, type VideoMaskPlugin,
  type VideoShaderPassDescriptor, type VideoShaderPlugin, type WorkspacePlugin,
  type PlaybackFilterPlugin, type VideoEdgeProfile, type WorkspaceSession,
} from '@mediamanager/plugin-sdk';

export interface ConnectionSlot {
  slotId: string;
  pluginId: string;
  serverId: string;
  /** Local display name. When an alias is in use, retain the provider name for reset. */
  serverName: string;
  reportedServerName?: string;
  address?: string;
  userId?: string;
  username?: string;
  deviceId: string;
  capabilities: readonly SourceDomainCapability[];
  playable: boolean;
  /** The provider authenticated a management-only credential. */
  isApiKeyAdmin: boolean;
  enabled: boolean;
}

export function createConnectionSlot(input: Omit<ConnectionSlot, 'capabilities' | 'playable' | 'isApiKeyAdmin' | 'enabled'> & {
  capabilities?: readonly SourceDomainCapability[];
  playable?: boolean;
  isApiKeyAdmin?: boolean;
  accountKind?: SourceAccountKind;
  enabled?: boolean;
}): ConnectionSlot {
  const { accountKind, ...rest } = input;
  const capabilities = [...new Set(rest.capabilities ?? [])];
  const isApiKeyAdmin = accountKind === 'admin-api-key' || rest.isApiKeyAdmin === true;
  const declaredPlayable = rest.playable ?? capabilities.includes('playback');
  return {
    ...rest,
    capabilities: isApiKeyAdmin ? capabilities.filter(value => value === 'declarativeAdmin') : capabilities,
    playable: isApiKeyAdmin ? false : declaredPlayable,
    isApiKeyAdmin,
    enabled: rest.enabled ?? true,
  };
}

/** Personal views (continue watching, playlists, watch history) must exclude admin API-key-only slots. */
export function isPersonalMediaSlot(slot: ConnectionSlot): boolean {
  return slot.enabled && slot.playable && !slot.isApiKeyAdmin;
}

/** Unavailable accounts stay visible for recovery, but cannot provide live services. */
export function accessibleMediaSlots(scope: {
  slots: readonly ConnectionSlot[];
  unavailable: readonly string[];
  locked?: readonly string[];
}, purpose: 'online' | 'downloads' = 'online'): ConnectionSlot[] {
  return scope.slots.filter(slot => {
    if (!isPersonalMediaSlot(slot) || scope.locked?.includes(slot.slotId)) return false;
    const available = !scope.unavailable.includes(slot.slotId);
    if (purpose === 'online') return available;
    // A failed restore cannot attest to a PIN-capable profile's lock state.
    return !!slot.userId && slot.capabilities.includes('offlineDownload')
      && (available || !slot.capabilities.includes('profileLock'));
  });
}

/**
 * Enforce the single-stream reporting boundary: playback events may ONLY be reported to the
 * single playable server slot currently serving the active media stream.
 */
export function canReportPlaybackToSlot(activeStreamSlotId: string, targetSlot: ConnectionSlot): boolean {
  return targetSlot.enabled && targetSlot.playable && !targetSlot.isApiKeyAdmin && activeStreamSlotId === targetSlot.slotId;
}

/**
 * Cross-source state aggregation (forwarding watch state/favorites produced on another slot)
 * is exclusively permitted toward slots declaring the `crossSourceSyncHub` capability.
 */
export function canSyncCrossSourceStateToSlot(originSlotId: string, targetSlot: ConnectionSlot): boolean {
  if (!targetSlot.enabled || targetSlot.isApiKeyAdmin) return false;
  if (originSlotId === targetSlot.slotId) return true;
  return targetSlot.capabilities.includes('crossSourceSyncHub');
}

export interface CatalogCandidate {
  mediaCard?: SourceMediaCard;
  slotId: string;
  itemId: string;
  /** Artist cards can be grouped, but never carry media progress. */
  domain: MediaDomain | 'artist';
  playable: boolean;
  title: string;
  episodeOrder?: SourceEpisodeOrder;
  titleLanguage?: string;
  overviewLanguage?: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview?: string;
  posterUrl?: string;
  providerIds?: ProviderIds;
}

export interface MergedMediaGroup {
  key: string;
  domain: CatalogCandidate['domain'];
  providerIds: ProviderIds;
  sources: CatalogCandidate[];
}

const AUTHORITATIVE_KEYS: readonly (keyof ProviderIds)[] = ['tmdb', 'imdb', 'tvdb', 'musicbrainz', 'anilist'];

export function normalizeProviderIds(raw?: ProviderIds): ProviderIds {
  const result: ProviderIds = {};
  if (!raw) return result;
  for (const key of AUTHORITATIVE_KEYS) {
    const value = raw[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    result[key] = key === 'imdb' || key === 'musicbrainz' ? trimmed.toLowerCase() : trimmed;
  }
  return result;
}

/**
 * Two ProviderIds sets match conservatively iff:
 * 1. At least one authoritative ID is present and equal in both, AND
 * 2. Zero authoritative IDs present in both have conflicting values.
 */
export function providerIdsCompatible(left: ProviderIds, right: ProviderIds): boolean {
  let matched = false;
  for (const key of AUTHORITATIVE_KEYS) {
    const a = left[key];
    const b = right[key];
    if (!a || !b) continue;
    if (a !== b) return false;
    matched = true;
  }
  return matched;
}

export interface MergeCatalogOptions {
  participatingSlotCount?: number;
  hasPartialFailure?: boolean;
  hasMorePages?: boolean;
}

function canonicalProviderKey(domain: CatalogCandidate['domain'], ids: ProviderIds): string {
  return `${domain}:${AUTHORITATIVE_KEYS.filter(k => ids[k]).map(k => `${k}=${ids[k]}`).join(',')}`;
}

function providerIdCount(ids: ProviderIds): number {
  let count = 0;
  for (const key of AUTHORITATIVE_KEYS) {
    if (ids[key]) count++;
  }
  return count;
}

function mergeProviderIdSets(items: readonly { ids: ProviderIds }[]): ProviderIds | null {
  const merged: ProviderIds = {};
  for (const item of items) {
    for (const key of AUTHORITATIVE_KEYS) {
      const value = item.ids[key];
      if (!value) continue;
      if (merged[key] && merged[key] !== value) return null;
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Order-independent, conflict-free ProviderIds merging within identical entity domains.
 * Deduplicates repeated (domain, slotId, itemId) candidates, clusters conflict-free
 * connected components identically regardless of input permutation, and splits conflicting
 * components deterministically so no two conflicting IDs ever share a group.
 */
export function mergeCatalogEntries(
  candidates: readonly CatalogCandidate[],
  options?: MergeCatalogOptions,
): {
  groups: MergedMediaGroup[];
  totalCountKnown: boolean;
} {
  interface IndexedCandidate {
    index: number;
    candidate: CatalogCandidate;
    ids: ProviderIds;
    hasAuthority: boolean;
  }

  const distinctSlots = new Set<string>();
  const seenKey = new Set<string>();
  const normalized: IndexedCandidate[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i]!;
    distinctSlots.add(raw.slotId);
    const dedupKey = `${raw.domain}\0${raw.slotId}\0${raw.itemId}`;
    if (seenKey.has(dedupKey)) continue;
    seenKey.add(dedupKey);
    const ids = normalizeProviderIds(raw.providerIds);
    const hasAuthority = AUTHORITATIVE_KEYS.some(key => Boolean(ids[key]));
    normalized.push({ index: i, candidate: { ...raw, providerIds: ids }, ids, hasAuthority });
  }

  const grouped: { firstIndex: number; group: MergedMediaGroup }[] = [];
  const byDomain = new Map<CatalogCandidate['domain'], IndexedCandidate[]>();

  for (const entry of normalized) {
    if (!entry.hasAuthority) {
      grouped.push({
        firstIndex: entry.index,
        group: {
          key: `${entry.candidate.domain}:${entry.candidate.slotId}:${entry.candidate.itemId}`,
          domain: entry.candidate.domain,
          providerIds: {},
          sources: [entry.candidate],
        },
      });
      continue;
    }
    const list = byDomain.get(entry.candidate.domain) ?? [];
    list.push(entry);
    byDomain.set(entry.candidate.domain, list);
  }

  for (const [domain, items] of byDomain) {
    // Build compatibility adjacency via inverted index of (providerKey, value).
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < items.length; i++) {
      const ids = items[i]!.ids;
      for (const key of AUTHORITATIVE_KEYS) {
        const value = ids[key];
        if (!value) continue;
        const token = `${key}=${value}`;
        const bucket = buckets.get(token) ?? [];
        bucket.push(i);
        buckets.set(token, bucket);
      }
    }

    const visited = new Uint8Array(items.length);
    for (let start = 0; start < items.length; start++) {
      if (visited[start]) continue;
      const component: IndexedCandidate[] = [];
      const queue = [start];
      visited[start] = 1;
      while (queue.length) {
        const idx = queue.pop()!;
        const current = items[idx]!;
        component.push(current);
        for (const key of AUTHORITATIVE_KEYS) {
          const value = current.ids[key];
          if (!value) continue;
          const neighbors = buckets.get(`${key}=${value}`);
          if (!neighbors) continue;
          for (const nextIdx of neighbors) {
            if (visited[nextIdx]) continue;
            if (providerIdsCompatible(current.ids, items[nextIdx]!.ids)) {
              visited[nextIdx] = 1;
              queue.push(nextIdx);
            }
          }
        }
      }

      const unifiedIds = mergeProviderIdSets(component);
      if (unifiedIds) {
        // Conflict-free connected component: order-independent single merged group!
        component.sort((a, b) => a.index - b.index);
        grouped.push({
          firstIndex: component[0]!.index,
          group: {
            key: canonicalProviderKey(domain, unifiedIds),
            domain,
            providerIds: unifiedIds,
            sources: component.map(entry => entry.candidate),
          },
        });
        continue;
      }

      // Component contains an internal ID conflict: sort canonically so partitioning
      // is invariant to input order, then assign each member to the first compatible subgroup.
      const canonical = [...component].sort((a, b) => {
        const countDiff = providerIdCount(b.ids) - providerIdCount(a.ids);
        if (countDiff !== 0) return countDiff;
        const keyDiff = canonicalProviderKey(domain, a.ids).localeCompare(canonicalProviderKey(domain, b.ids));
        if (keyDiff !== 0) return keyDiff;
        const slotDiff = a.candidate.slotId.localeCompare(b.candidate.slotId);
        if (slotDiff !== 0) return slotDiff;
        return a.candidate.itemId.localeCompare(b.candidate.itemId);
      });

      const subGroups: { entries: IndexedCandidate[]; providerIds: ProviderIds }[] = [];
      for (const entry of canonical) {
        const target = subGroups.find(sub =>
          providerIdsCompatible(sub.providerIds, entry.ids)
          && sub.entries.every(existing =>
            AUTHORITATIVE_KEYS.every(key => !existing.ids[key] || !entry.ids[key] || existing.ids[key] === entry.ids[key])));
        if (target) {
          target.entries.push(entry);
          for (const key of AUTHORITATIVE_KEYS) {
            if (!target.providerIds[key] && entry.ids[key]) target.providerIds[key] = entry.ids[key];
          }
        } else {
          subGroups.push({ entries: [entry], providerIds: { ...entry.ids } });
        }
      }

      for (const sub of subGroups) {
        sub.entries.sort((a, b) => a.index - b.index);
        grouped.push({
          firstIndex: sub.entries[0]!.index,
          group: {
            key: canonicalProviderKey(domain, sub.providerIds),
            domain,
            providerIds: sub.providerIds,
            sources: sub.entries.map(entry => entry.candidate),
          },
        });
      }
    }
  }

  grouped.sort((a, b) => a.firstIndex - b.firstIndex);
  const slotCount = Math.max(distinctSlots.size, options?.participatingSlotCount ?? 0);
  const totalCountKnown = !options?.hasPartialFailure && !options?.hasMorePages && slotCount <= 1;
  return { groups: grouped.map(item => item.group), totalCountKnown };
}

function priorityRank(slotId: string, priorityOrder: readonly string[]): number {
  const index = priorityOrder.indexOf(slotId);
  return index >= 0 ? index : Number.MAX_SAFE_INTEGER;
}

/**
 * Level 1 (Poster Wall / List Card): honors the global priority stack including pure
 * metadata discovery plugins. Playable slots ranked above metadata-only plugins override them;
 * playable slots ranked below inherit the metadata plugin's card title and artwork.
 */
export function resolveCardPresentation(group: MergedMediaGroup, priorityOrder: readonly string[]): CatalogCandidate {
  const ordered = [...group.sources].sort((a, b) => priorityRank(a.slotId, priorityOrder) - priorityRank(b.slotId, priorityOrder));
  return ordered[0]!;
}

/**
 * Level 2 (Movie / Series Detail & Episodes): if at least one playable server owns
 * the item, ignores pure metadata sources and binds detail metadata + episode groups
 * to the highest-priority playable server (or the user's explicitly selected edition/server).
 * Falls back to a pure metadata source only when no playable server owns the item.
 */
export function resolveDetailTarget(
  group: MergedMediaGroup,
  priorityOrder: readonly string[],
  selectedSlotId?: string,
): { target: CatalogCandidate; playableAlternatives: CatalogCandidate[]; metadataOnlyFallback: boolean } {
  const playable = group.sources
    .filter(source => source.playable)
    .sort((a, b) => priorityRank(a.slotId, priorityOrder) - priorityRank(b.slotId, priorityOrder));
  if (playable.length) {
    const explicit = selectedSlotId ? playable.find(source => source.slotId === selectedSlotId) : undefined;
    return { target: explicit ?? playable[0]!, playableAlternatives: playable, metadataOnlyFallback: false };
  }
  return { target: resolveCardPresentation(group, priorityOrder), playableAlternatives: [], metadataOnlyFallback: true };
}

function parseTimestamp(iso?: string, fallbackYear?: number): number {
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof fallbackYear === 'number' && Number.isInteger(fallbackYear) && fallbackYear > 0) {
    return Date.UTC(fallbackYear, 0, 1);
  }
  return -Infinity;
}

export interface ReleaseSortOptions {
  nowMs?: number;
  excludeUnreleased?: boolean;
  locale?: string;
}

export function releaseTimestamp(item: Pick<CatalogCandidate, 'premiereDate' | 'latestEpisodeAiredAt' | 'year'>,
  series: boolean, now?: number): number {
  const premiere = parseTimestamp(item.premiereDate, item.year);
  if (!series) return premiere;
  const aired = parseTimestamp(item.latestEpisodeAiredAt);
  // A scheduled episode should not displace a series that has already premiered.
  if (now !== undefined && aired > now && Number.isFinite(premiere) && premiere <= now) return premiere;
  return Number.isFinite(aired) ? aired : premiere;
}

/**
 * Default sort: newest release / newest aired episode descending, filtering future
 * unreleased placeholders when requested, with locale-aware natural title tie-breaking.
 */
export function sortByLatestRelease<T extends Pick<CatalogCandidate, 'domain' | 'title' | 'premiereDate' | 'latestEpisodeAiredAt' | 'year'>>(
  items: readonly T[],
  options: ReleaseSortOptions = {},
): T[] {
  const now = options.nowMs ?? Date.now();
  let collator: Intl.Collator;
  try {
    collator = new Intl.Collator(options.locale ?? 'en-US', { numeric: true, sensitivity: 'base' });
  } catch {
    collator = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
  }
  const releaseTime = (item: T) => releaseTimestamp(item, item.domain === 'series', options.excludeUnreleased ? now : undefined);
  const filtered = options.excludeUnreleased
    ? items.filter(item => {
        const ts = releaseTime(item);
        return ts === -Infinity || ts <= now;
      })
    : [...items];
  return filtered.sort((left, right) => {
    const leftTs = releaseTime(left);
    const rightTs = releaseTime(right);
    const diff = rightTs - leftTs;
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    if (!Number.isFinite(leftTs) && Number.isFinite(rightTs)) return 1;
    if (Number.isFinite(leftTs) && !Number.isFinite(rightTs)) return -1;
    return collator.compare(left.title, right.title);
  });
}

export interface VfsDeliveryRule {
  pathPrefix: string;
  mode: StreamDeliveryMode;
  proxyConfigured?: boolean;
}

export interface StreamRouteContext {
  virtualPath: string;
  rules: readonly VfsDeliveryRule[];
  upstreamUrl?: string;
  hasStaticCredentials?: boolean;
  requireCors: boolean;
  corsSupported?: boolean;
  proxyConfigured?: boolean;
}

function normalizeVirtualPath(path: string): string {
  const cleaned = path.replaceAll('\0', '').replaceAll('\\', '/').trim();
  const segments: string[] = [];
  for (const part of cleaned.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return '/' + segments.join('/');
}

function inspectUpstreamUrl(rawUrl?: string): 'none' | 'clean' | 'credentials' | 'invalid' {
  if (!rawUrl || !rawUrl.trim()) return 'none';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'invalid';
    if (parsed.username || parsed.password) return 'credentials';
    return 'clean';
  } catch {
    return 'invalid';
  }
}

/**
 * Resolve the effective four-tier network delivery mode by longest sub-path prefix,
 * enforcing credential safety (never 302 with static credentials) and Web CORS fallback.
 */
export function resolveStreamDeliveryRoute(context: StreamRouteContext): {
  mode: StreamDeliveryMode;
  matchedPrefix: string | null;
  downgradedReason?: 'static-credentials' | 'missing-cors' | 'missing-proxy' | 'invalid-url';
} {
  const target = normalizeVirtualPath(context.virtualPath);
  let matched: VfsDeliveryRule | undefined;
  let longest = -1;
  for (const rule of context.rules) {
    const prefix = normalizeVirtualPath(rule.pathPrefix);
    const fits = prefix === '/' || target === prefix || target.startsWith(prefix + '/');
    if (fits && prefix.length > longest) {
      longest = prefix.length;
      matched = { ...rule, pathPrefix: prefix };
    }
  }
  const hasProxy = Boolean(matched?.proxyConfigured ?? context.proxyConfigured);
  const requested: StreamDeliveryMode = matched?.mode ?? 'server';

  if (requested === 'redirect-302') {
    const urlCheck = inspectUpstreamUrl(context.upstreamUrl);
    if (urlCheck === 'invalid') {
      return { mode: 'server', matchedPrefix: matched?.pathPrefix ?? null, downgradedReason: 'invalid-url' };
    }
    if (context.hasStaticCredentials || urlCheck === 'credentials') {
      return { mode: hasProxy ? 'redirect-proxy' : 'server', matchedPrefix: matched?.pathPrefix ?? null, downgradedReason: 'static-credentials' };
    }
    if (context.requireCors && context.corsSupported === false) {
      return { mode: hasProxy ? 'redirect-proxy' : 'server', matchedPrefix: matched?.pathPrefix ?? null, downgradedReason: 'missing-cors' };
    }
  }
  if ((requested === 'redirect-proxy' || requested === 'proxy-via-server') && !hasProxy) {
    return { mode: 'server', matchedPrefix: matched?.pathPrefix ?? null, downgradedReason: 'missing-proxy' };
  }
  return { mode: requested, matchedPrefix: matched?.pathPrefix ?? null };
}

export interface RawPluginModuleExports {
  connectSource?: SourcePlugin['connect'];
  restoreSource?: SourcePlugin['restore'];
  beginDeviceSignIn?: SourcePlugin['beginDeviceSignIn'];
  fetchDanmakuComments?: DanmakuPlugin['fetchComments'];
  findDanmakuMatches?: DanmakuPlugin['findMatches'];
  filterDanmakuComments?(comments: readonly DanmakuComment[], rules: readonly DanmakuFilterRule[]): readonly DanmakuComment[] | Promise<readonly DanmakuComment[]>;
  describeVideoMask?: VideoMaskPlugin['describeMask'];
  describeSpatialDepth?: SpatialDepthPlugin['describeDepth'];
  listPlaybackFilters?: PlaybackFilterPlugin['listPlaybackFilters'];
  detectPlaybackCrop?: PlaybackFilterPlugin['detectPlaybackCrop'];
  listVideoShaderPasses?: VideoShaderPlugin['listPasses'];
  openWorkspace?: WorkspacePlugin['openWorkspace'];
}

export interface RawDiscoveredPlugin {
  manifest: unknown;
  loadModule?(signal?: AbortSignal): Promise<RawPluginModuleExports>;
  readTextAsset?(relativePath: string): Promise<string>;
}

export interface DiscoverSourcePluginsOptions {
  availableHostCapabilities?: ReadonlySet<HostCapability>;
}

/**
 * Validate and wrap raw discovered plugin packages into lazy-loaded SourcePlugin descriptors.
 * Ordering is strictly capability-driven (defaultEnabled -> playback -> crossSourceSyncHub -> id)
 * without hardcoding any specific plugin name or protocol. Rejects duplicate plugin IDs and
 * enforces requiredHostCapabilities when host capabilities are provided.
 */
export function buildDiscoveredSourcePlugins(
  rawEntries: readonly RawDiscoveredPlugin[],
  options?: DiscoverSourcePluginsOptions,
): SourcePlugin[] {
  const plugins: SourcePlugin[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawEntries) {
    const checked = validatePluginManifest(raw.manifest);
    if (!checked.valid || checked.manifest.slot !== 'source' || !checked.manifest.entry || !raw.loadModule) continue;
    const manifest = checked.manifest;
    if (seenIds.has(manifest.id)) continue;
    if (options?.availableHostCapabilities && !checkHostCapabilities(manifest, options.availableHostCapabilities).eligible) {
      continue;
    }
    seenIds.add(manifest.id);
    const loader = raw.loadModule;
    plugins.push({
      manifest,
      async connect(values, context) {
        const mod = await loader();
        if (typeof mod.connectSource !== 'function') throw new Error('response');
        return mod.connectSource(values, context);
      },
      async restore(context) {
        const mod = await loader();
        if (typeof mod.restoreSource !== 'function') throw new Error('unsupported');
        return mod.restoreSource(context);
      },
      beginDeviceSignIn: manifest.sourceCapabilities?.includes('deviceSignIn') ? async (values, context) => {
        const mod = await loader();
        if (typeof mod.beginDeviceSignIn !== 'function') throw new Error('unsupported');
        return mod.beginDeviceSignIn(values, context);
      } : undefined,
    });
  }
  return plugins.sort((a, b) => {
    const aEnabled = a.manifest.defaultEnabled !== false ? 0 : 1;
    const bEnabled = b.manifest.defaultEnabled !== false ? 0 : 1;
    if (aEnabled !== bEnabled) return aEnabled - bEnabled;
    const aPlayable = a.manifest.sourceCapabilities?.includes('playback') ? 0 : 1;
    const bPlayable = b.manifest.sourceCapabilities?.includes('playback') ? 0 : 1;
    if (aPlayable !== bPlayable) return aPlayable - bPlayable;
    const aHub = a.manifest.sourceCapabilities?.includes('crossSourceSyncHub') ? 0 : 1;
    const bHub = b.manifest.sourceCapabilities?.includes('crossSourceSyncHub') ? 0 : 1;
    if (aHub !== bHub) return aHub - bHub;
    return a.manifest.id.localeCompare(b.manifest.id);
  });
}

export interface RegisteredPluginStatus {
  id: string;
  name: string;
  version: string;
  slot: PluginSlot;
  defaultEnabled: boolean;
  enabled: boolean;
  eligible: boolean;
  missingHostCapabilities: readonly HostCapability[];
  manifest: PluginManifest;
}

export interface PluginRuntimeRegistryOptions {
  availableHostCapabilities?: ReadonlySet<HostCapability>;
  storageBackend?: KeyValueBackend;
  scopedStorage?: (pluginId: string, instanceSlotId: string) => SourcePluginConnectContext['storage'];
  fetchSource?: (address: string, pluginId: string) => NonNullable<SourcePluginConnectContext['fetch']>;
  deviceId?: string;
  appVersion?: string;
  locale?: string;
  formatLocale?: string;
  hourCycle?: SourcePluginConnectContext['hourCycle'];
  scopedWebEngine?: (pluginId: string, instanceSlotId: string) => HostWebEngine | undefined;
  webPreferences?: SourcePluginConnectContext['storage'];
}

/**
 * Protocol-neutral multi-slot plugin runtime registry.
 * Enforces host capability gating, default-OFF fidelity rules for pixel/depth/mask plugins,
 * per-(pluginId, instanceSlotId) ScopedStorage isolation, and immediate teardown on disable.
 */
export function createPluginRuntimeRegistry(
  rawEntries: readonly RawDiscoveredPlugin[],
  options: PluginRuntimeRegistryOptions = {},
) {
  const hostCaps = options.availableHostCapabilities ?? new Set<HostCapability>();
  const backend = options.storageBackend ?? createMemoryBackend();
  let locale = options.locale ?? 'en-US';
  const deviceId = options.deviceId ?? 'host-runtime';
  const appVersion = options.appVersion ?? '0.1.0-dev.0';

  interface CatalogRecord {
    manifest: PluginManifest;
    eligible: boolean;
    missing: HostCapability[];
    defaultEnabled: boolean;
    loadModule?: RawDiscoveredPlugin['loadModule'];
    readTextAsset?: (relativePath: string) => Promise<string>;
  }

  const records = new Map<string, CatalogRecord>();
  const order: string[] = [];
  const activations = new Map<string, AbortController>();
  const opening = new Map<string, Promise<WorkspaceSession>>();
  const activeWorkspaces = new Map<string, WorkspaceSession>();

  for (const raw of rawEntries) {
    const checked = validatePluginManifest(raw.manifest);
    if (!checked.valid) continue;
    const manifest = checked.manifest;
    if (records.has(manifest.id)) continue;
    if ((manifest.slot === 'source' || manifest.slot === 'danmaku' || manifest.slot === 'workspace' || manifest.slot === 'spatial-depth') && !raw.loadModule) {
      continue;
    }
    const gate = checkHostCapabilities(manifest, hostCaps);
    const mustDefaultOff =
      manifest.slot === 'spatial-depth'
      || manifest.slot === 'playback-filter'
      || manifest.slot === 'video-shader'
      || manifest.slot === 'video-mask'
      || (manifest.slot === 'source' && !(manifest.sourceCapabilities?.includes('playback') ?? false));
    const defaultEnabled = mustDefaultOff ? false : manifest.defaultEnabled !== false;
    records.set(manifest.id, {
      manifest,
      eligible: gate.eligible,
      missing: gate.missing,
      defaultEnabled,
      loadModule: raw.loadModule,
      readTextAsset: raw.readTextAsset,
    });
    order.push(manifest.id);
    if (defaultEnabled && gate.eligible) {
      activations.set(manifest.id, new AbortController());
    }
  }

  function makeContext({ manifest: plugin, signal }: { manifest: PluginManifest; signal: AbortSignal }, instanceSlotId = 'default', values?: SourcePluginFieldValues): SourcePluginConnectContext {
    const storage = options.scopedStorage?.(plugin.id, instanceSlotId) ?? createScopedStorage(backend, plugin.id, instanceSlotId);
    const address = connectionAddress(plugin, values ?? {}) ?? plugin.networkOrigins?.[0];
    const transport = address ? options.fetchSource?.(address, plugin.id) : undefined;
    function granted<T>(run: () => Promise<T>) {
      if (signal.aborted) return Promise.reject<T>(Error('forbidden'));
      return during(signal, run());
    }
    const grantsWebEngine = hostCaps.has('webEngine') && Boolean(plugin.requiredHostCapabilities?.includes('webEngine'));
    const engine = grantsWebEngine ? options.scopedWebEngine?.(plugin.id, instanceSlotId) : undefined;
    return {
      deviceId,
      appVersion,
      locale,
      formatLocale: options.formatLocale,
      hourCycle: options.hourCycle,
      signal,
      storage: {
        get: key => granted(() => storage.get(key)),
        set: (key, value) => granted(() => storage.set(key, value)),
        listKeys: () => granted(() => storage.listKeys()),
        delete: key => granted(() => storage.delete(key)),
      },
      fetch: transport && ((input, init) => granted(() => transport(input, init))),
      webEngine: engine && bindWebEngine(engine, signal, granted, {
        storage, fetch: transport, preferences: options.webPreferences ?? storage, locale, restricted: !!plugin.webMatches,
      }),
    };
  }

  // Re-enabling a provider creates a new lifetime. A result from the retired
  // lifetime must never be accepted merely because its ID is enabled again.
  function during<T>(signal: AbortSignal, value: T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(Error('forbidden'));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      void Promise.resolve(value).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }

  function requireActiveRecord(pluginId: string, expectedSlot: PluginSlot) {
    const rec = records.get(pluginId);
    if (!rec || rec.manifest.slot !== expectedSlot) throw new Error('response');
    if (!rec.eligible) throw new Error('unsupported');
    const signal = activations.get(pluginId)?.signal;
    if (!signal) throw new Error('forbidden');
    const check = () => { if (signal.aborted) throw Error('forbidden'); };
    return {
      manifest: rec.manifest, signal, check,
      async loadModule() {
        check();
        if (!rec.loadModule) throw Error('response');
        return during(signal, rec.loadModule(signal));
      },
      result<T>(value: T | Promise<T>) { return during(signal, value); },
    };
  }

  function snapshot(slotFilter?: PluginSlot): RegisteredPluginStatus[] {
    return order
      .map(id => records.get(id)!)
      .filter(rec => !slotFilter || rec.manifest.slot === slotFilter)
      .map(rec => ({
        id: rec.manifest.id,
        name: rec.manifest.name,
        version: rec.manifest.version,
        slot: rec.manifest.slot,
        defaultEnabled: rec.defaultEnabled,
        enabled: rec.eligible && activations.has(rec.manifest.id),
        eligible: rec.eligible,
        missingHostCapabilities: rec.missing,
        manifest: rec.manifest,
      }));
  }

  return {
    setLocale(nextLocale: string) {
      if (nextLocale.trim()) locale = nextLocale.trim();
    },

    listPlugins(slot?: PluginSlot): RegisteredPluginStatus[] {
      return snapshot(slot);
    },

    async setPluginEnabled(pluginId: string, enabled: boolean): Promise<RegisteredPluginStatus[]> {
      const rec = records.get(pluginId);
      if (!rec) throw new Error('response');
      if (enabled) {
        if (!rec.eligible) throw new Error('unsupported');
        if (!activations.has(pluginId)) activations.set(pluginId, new AbortController());
      } else {
        const lifetime = activations.get(pluginId);
        activations.delete(pluginId);
        const sessions: WorkspaceSession[] = [];
        for (const key of opening.keys()) if (key.startsWith(pluginId + '::')) opening.delete(key);
        for (const [key, session] of activeWorkspaces) {
          if (!key.startsWith(pluginId + '::')) continue;
          activeWorkspaces.delete(key);
          sessions.push(session);
        }
        lifetime?.abort();
        await Promise.allSettled(sessions.map(session => session.dispose()));
      }
      return snapshot();
    },

    async readPluginTextAsset(pluginId: string, assetPath: string): Promise<string> {
      const rec = records.get(pluginId);
      const signal = activations.get(pluginId)?.signal;
      if (!rec || !rec.eligible || !signal) throw new Error('forbidden');
      const allowed = rec.manifest.assets?.includes(assetPath)
        || rec.manifest.webMatches?.some(rule => rule.cssAssets?.includes(assetPath) || rule.jsAssets?.includes(assetPath));
      if (!allowed || !rec.readTextAsset) throw new Error('forbidden');
      return during(signal, rec.readTextAsset(assetPath));
    },

    async findDanmakuMatches(pluginId: string, fingerprint: DanmakuFingerprint, values: SourcePluginFieldValues,
      method: 'match' | 'search', instanceSlotId = 'default') {
      const rec = requireActiveRecord(pluginId, 'danmaku');
      const mod = await rec.loadModule();
      rec.check();
      if (!mod.findDanmakuMatches) throw new Error('unsupported');
      return rec.result(mod.findDanmakuMatches(fingerprint, makeContext(rec, instanceSlotId, values), values, method));
    },

    async filterDanmaku(pluginId: string, comments: readonly DanmakuComment[], rules: readonly DanmakuFilterRule[]) {
      const rec = requireActiveRecord(pluginId, 'danmaku');
      const mod = await rec.loadModule();
      rec.check();
      return rec.result((mod.filterDanmakuComments ?? applyStandardDanmakuFilters)(comments, rules));
    },

    async fetchDanmaku(
      pluginId: string,
      fingerprint: DanmakuFingerprint,
      values?: SourcePluginFieldValues,
      rules?: readonly DanmakuFilterRule[],
      instanceSlotId = 'default',
      match?: DanmakuMatch,
    ): Promise<readonly DanmakuComment[]> {
      const rec = requireActiveRecord(pluginId, 'danmaku');
      const mod = await rec.loadModule();
      rec.check();
      if (typeof mod.fetchDanmakuComments !== 'function') throw new Error('response');
      const comments = await rec.result(mod.fetchDanmakuComments(fingerprint, makeContext(rec, instanceSlotId, values), values, match));
      rec.check();
      if (rules?.length) {
        if (typeof mod.filterDanmakuComments === 'function') {
          return rec.result(mod.filterDanmakuComments(comments, rules));
        }
        return applyStandardDanmakuFilters(comments, rules);
      }
      return comments;
    },

    async describeVideoMask(
      pluginId: string,
      values: SourcePluginFieldValues = {},
      instanceSlotId = 'default',
    ): Promise<VideoMaskDescriptor> {
      const rec = requireActiveRecord(pluginId, 'video-mask');
      const mod = await rec.loadModule();
      rec.check();
      if (typeof mod.describeVideoMask !== 'function') throw new Error('response');
      return rec.result(mod.describeVideoMask(values, makeContext(rec, instanceSlotId)));
    },

    async describeSpatialDepth(
      pluginId: string,
      values: SourcePluginFieldValues = {},
      instanceSlotId = 'default',
    ): Promise<SpatialDepthDescriptor> {
      const rec = requireActiveRecord(pluginId, 'spatial-depth');
      const mod = await rec.loadModule();
      rec.check();
      if (typeof mod.describeSpatialDepth !== 'function') throw new Error('response');
      const descriptor = await rec.result(mod.describeSpatialDepth(values, makeContext(rec, instanceSlotId)));
      const roles = [descriptor.modelMetadataAsset, descriptor.preprocessShaderAsset, descriptor.sceneShaderAsset,
        descriptor.normalizeShaderAsset, descriptor.dibrShaderAsset];
      if (!roles.every(asset => rec.manifest.assets?.includes(asset))) throw new Error('Undeclared depth asset');
      return descriptor;
    },

    async listPlaybackFilters(pluginId: string) {
      const rec = requireActiveRecord(pluginId, 'playback-filter');
      const module = await rec.loadModule();
      rec.check();
      if (!module?.listPlaybackFilters) throw new Error('Unsupported playback filter provider');
      return rec.result(module.listPlaybackFilters());
    },

    async detectPlaybackCrop(pluginId: string, preset: string, frame: VideoEdgeProfile) {
      const rec = requireActiveRecord(pluginId, 'playback-filter');
      const module = await rec.loadModule();
      rec.check();
      if (!module?.detectPlaybackCrop) throw new Error('Unsupported crop detector');
      return rec.result(module.detectPlaybackCrop(preset, frame));
    },

    async listVideoShaderPasses(
      pluginId: string,
      values: SourcePluginFieldValues = {},
      instanceSlotId = 'default',
    ): Promise<readonly VideoShaderPassDescriptor[]> {
      const rec = requireActiveRecord(pluginId, 'video-shader');
      const mod = await rec.loadModule();
      rec.check();
      if (typeof mod.listVideoShaderPasses !== 'function') throw new Error('response');
      return rec.result(mod.listVideoShaderPasses(values, makeContext(rec, instanceSlotId)));
    },

    async openWorkspace(
      pluginId: string,
      values: SourcePluginFieldValues = {},
      instanceSlotId = 'default',
    ): Promise<WorkspaceSession> {
      const rec = requireActiveRecord(pluginId, 'workspace');
      const cacheKey = `${pluginId}::${instanceSlotId}`;
      const existing = activeWorkspaces.get(cacheKey);
      if (existing) return existing;
      const previous = opening.get(cacheKey);
      if (previous) return previous;
      const next = rec.result((async () => {
        const mod = await rec.loadModule();
        rec.check();
        if (typeof mod.openWorkspace !== 'function') throw new Error('response');
        const session = await mod.openWorkspace(values, makeContext(rec, instanceSlotId));
        if (rec.signal.aborted) {
          await session.dispose();
          throw Error('forbidden');
        }
        activeWorkspaces.set(cacheKey, session);
        return session;
      })());
      opening.set(cacheKey, next);
      try { return await next; }
      finally { if (opening.get(cacheKey) === next) opening.delete(cacheKey); }
    },

    async disposeAll(): Promise<void> {
      const sessions = [...activeWorkspaces.values()];
      activeWorkspaces.clear();
      opening.clear();
      const lifetimes = [...activations.values()];
      activations.clear();
      for (const lifetime of lifetimes) lifetime.abort();
      await Promise.allSettled(sessions.map(session => session.dispose()));
    },
  };
}

export function applyStandardDanmakuFilters(
  comments: readonly DanmakuComment[],
  rules: readonly DanmakuFilterRule[],
): DanmakuComment[] {
  const activeRules = rules.filter(rule => rule.enabled && rule.pattern.trim());
  if (!activeRules.length) return [...comments];
  const compiledRegexes = new Map<string, RegExp>();
  for (const rule of activeRules) {
    if (rule.kind === 'regex') {
      try {
        compiledRegexes.set(rule.id, new RegExp(rule.pattern, 'i'));
      } catch {
        // Ignore malformed user regex instead of crashing playback.
      }
    }
  }
  return comments.filter(comment => {
    for (const rule of activeRules) {
      if (rule.kind === 'mode' && (comment.mode ?? 'scroll') === rule.pattern) return false;
      if (rule.kind === 'keyword' && comment.text.toLowerCase().includes(rule.pattern.toLowerCase())) return false;
      if (rule.kind === 'regex' && compiledRegexes.get(rule.id)?.test(comment.text)) return false;
      if (rule.kind === 'source' && comment.source?.toLowerCase() === rule.pattern.trim().toLowerCase()) return false;
      if (rule.kind === 'below-level' && comment.level !== undefined && comment.level < Number(rule.pattern)) return false;
    }
    return true;
  });
}

export const DEFAULT_ASYMMETRIC_PROTECTED_FIELDS: readonly string[] = [
  'BlockedMediaFolders',
  'BlockedChannels',
  'EnableLyricManagement',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepCloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => deepCloneValue(item)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepCloneValue(v);
    return out as T;
  }
  return value;
}

function deepEqualValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, idx) => deepEqualValue(item, right[idx]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length && leftKeys.every(key => Object.hasOwn(right, key) && deepEqualValue(left[key], right[key]));
  }
  return false;
}

/**
 * Compute changed top-level field keys relative to a GET baseline snapshot so declarative
 * administration views only surface the confirmation bar when real modifications exist.
 */
export function computeAdminDiffKeys(
  baselineSnapshot: Readonly<Record<string, unknown>>,
  draftValues: Readonly<Record<string, unknown>>,
): string[] {
  const changed: string[] = [];
  for (const [key, value] of Object.entries(draftValues)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(baselineSnapshot, key) || !deepEqualValue(baselineSnapshot[key], value)) {
      changed.push(key);
    }
  }
  return changed.sort();
}

/**
 * Merge partial administrator edits onto a full GET baseline snapshot before submitting to
 * full-replacement configuration endpoints. Preserves all unmodified baseline fields and blocks
 * accidental blanking of read/write asymmetric fields unless explicitly included in `explicitlyTouchedKeys`.
 */
export function mergeAdminBaselineSnapshot(
  baselineSnapshot: Readonly<Record<string, unknown>>,
  changes: Readonly<Record<string, unknown>>,
  options: {
    asymmetricProtectedFields?: readonly string[];
    explicitlyTouchedKeys?: ReadonlySet<string>;
  } = {},
): { payload: Record<string, unknown>; protectedSkipped: string[] } {
  const protectedFields = new Set(options.asymmetricProtectedFields ?? DEFAULT_ASYMMETRIC_PROTECTED_FIELDS);
  const payload = deepCloneValue(baselineSnapshot) as Record<string, unknown>;
  const protectedSkipped: string[] = [];

  for (const [key, nextVal] of Object.entries(changes)) {
    if (nextVal === undefined) continue;
    if (protectedFields.has(key) && options.explicitlyTouchedKeys && !options.explicitlyTouchedKeys.has(key)) {
      protectedSkipped.push(key);
      continue;
    }
    const baseVal = payload[key];
    if (isPlainObject(baseVal) && isPlainObject(nextVal)) {
      payload[key] = mergeAdminBaselineSnapshot(baseVal, nextVal).payload;
    } else {
      payload[key] = deepCloneValue(nextVal);
    }
  }
  return { payload, protectedSkipped };
}

export type { CrossSourceWatchEvent };
