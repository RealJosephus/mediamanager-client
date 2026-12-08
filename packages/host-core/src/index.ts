import {
  checkHostCapabilities, validatePluginManifest, type HostCapability, type MediaDomain, type ProviderIds,
  type SourceAccountKind, type SourceDomainCapability, type SourcePlugin, type StreamDeliveryMode,
} from '@mediamanager/plugin-sdk';

export interface ConnectionSlot {
  slotId: string;
  pluginId: string;
  serverId: string;
  serverName: string;
  address?: string;
  userId?: string;
  username?: string;
  deviceId: string;
  capabilities: readonly SourceDomainCapability[];
  playable: boolean;
  /** True when authenticated via an administrator API key with all-zero UserId. */
  isApiKeyAdmin: boolean;
  enabled: boolean;
}

const ZERO_GUID = '00000000000000000000000000000000';

export function isAdminApiKeyUserId(userId?: string | null): boolean {
  if (!userId) return false;
  return userId.replaceAll('-', '') === ZERO_GUID;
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
  const isApiKeyAdmin = rest.isApiKeyAdmin
    ?? (accountKind !== undefined ? accountKind === 'admin-api-key' : isAdminApiKeyUserId(rest.userId));
  const declaredPlayable = rest.playable ?? capabilities.includes('playback');
  return {
    ...rest,
    capabilities,
    playable: isApiKeyAdmin ? false : declaredPlayable,
    isApiKeyAdmin,
    enabled: rest.enabled ?? true,
  };
}

/** Personal views (continue watching, playlists, watch history) must exclude admin API-key-only slots. */
export function isPersonalMediaSlot(slot: ConnectionSlot): boolean {
  return slot.enabled && slot.playable && !slot.isApiKeyAdmin;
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
  slotId: string;
  itemId: string;
  domain: MediaDomain;
  playable: boolean;
  title: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview?: string;
  posterUrl?: string;
  providerIds?: ProviderIds;
}

export interface MergedMediaGroup {
  key: string;
  domain: MediaDomain;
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

function canonicalProviderKey(domain: MediaDomain, ids: ProviderIds): string {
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
  const byDomain = new Map<MediaDomain, IndexedCandidate[]>();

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
  const releaseTime = (item: T) => {
    if (item.domain === 'series') {
      const aired = parseTimestamp(item.latestEpisodeAiredAt, undefined);
      const premiered = parseTimestamp(item.premiereDate, item.year);
      // If a future scheduled episode date exists on an already-premiered series, fall back to premiereDate.
      if (options.excludeUnreleased && aired > now && premiered !== -Infinity && premiered <= now) {
        return premiered;
      }
      return aired !== -Infinity ? aired : premiered;
    }
    return parseTimestamp(item.premiereDate, item.year);
  };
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

export interface RawDiscoveredPlugin {
  manifest: unknown;
  loadModule(): Promise<{ connectSource?: SourcePlugin['connect'] }>;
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
    if (!checked.valid || checked.manifest.slot !== 'source' || !checked.manifest.entry) continue;
    const manifest = checked.manifest;
    if (seenIds.has(manifest.id)) continue;
    if (options?.availableHostCapabilities && !checkHostCapabilities(manifest, options.availableHostCapabilities).eligible) {
      continue;
    }
    seenIds.add(manifest.id);
    plugins.push({
      manifest,
      async connect(values, context) {
        const mod = await raw.loadModule();
        if (typeof mod.connectSource !== 'function') throw new Error('response');
        return mod.connectSource(values, context);
      },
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
