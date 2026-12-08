import {
  validatePluginManifest, type MediaDomain, type ProviderIds, type SourceDomainCapability,
  type SourcePlugin, type StreamDeliveryMode,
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
  enabled?: boolean;
}): ConnectionSlot {
  const capabilities = [...new Set(input.capabilities ?? [])];
  const isApiKeyAdmin = input.isApiKeyAdmin ?? isAdminApiKeyUserId(input.userId);
  const declaredPlayable = input.playable ?? capabilities.includes('playback');
  return {
    ...input,
    capabilities,
    playable: isApiKeyAdmin ? false : declaredPlayable,
    isApiKeyAdmin,
    enabled: input.enabled ?? true,
  };
}

/** Personal views (continue watching, playlists, watch history) must exclude admin API-key-only slots. */
export function isPersonalMediaSlot(slot: ConnectionSlot): boolean {
  return slot.enabled && slot.playable && !slot.isApiKeyAdmin;
}

/**
 * Enforce the single-stream reporting boundary: playback events may ONLY be reported to the
 * single server slot currently serving the active media stream.
 */
export function canReportPlaybackToSlot(activeStreamSlotId: string, targetSlot: ConnectionSlot): boolean {
  return targetSlot.enabled && !targetSlot.isApiKeyAdmin && activeStreamSlotId === targetSlot.slotId;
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

/**
 * Conservative, conflict-free ProviderIds merging within identical entity domains.
 * Prevents unconstrained transitive closure by checking every new member against
 * the group's entire accumulated authoritative ID set.
 */
export function mergeCatalogEntries(candidates: readonly CatalogCandidate[]): {
  groups: MergedMediaGroup[];
  totalCountKnown: boolean;
} {
  const groups: MergedMediaGroup[] = [];
  const distinctSlots = new Set<string>();
  for (const candidate of candidates) {
    distinctSlots.add(candidate.slotId);
    const ids = normalizeProviderIds(candidate.providerIds);
    const hasAuthority = AUTHORITATIVE_KEYS.some(key => Boolean(ids[key]));
    let target: MergedMediaGroup | undefined;
    if (hasAuthority) {
      target = groups.find(group => group.domain === candidate.domain
        && providerIdsCompatible(group.providerIds, ids)
        // Guard against any individual member conflict inside the group.
        && group.sources.every(existing => {
          const existingIds = normalizeProviderIds(existing.providerIds);
          return AUTHORITATIVE_KEYS.every(key => !existingIds[key] || !ids[key] || existingIds[key] === ids[key]);
        }));
    }
    if (target) {
      target.sources.push({ ...candidate, providerIds: ids });
      for (const key of AUTHORITATIVE_KEYS) {
        if (!target.providerIds[key] && ids[key]) target.providerIds[key] = ids[key];
      }
    } else {
      const key = hasAuthority
        ? `${candidate.domain}:${AUTHORITATIVE_KEYS.filter(k => ids[k]).map(k => `${k}=${ids[k]}`).join(',')}`
        : `${candidate.domain}:${candidate.slotId}:${candidate.itemId}`;
      groups.push({ key, domain: candidate.domain, providerIds: { ...ids }, sources: [{ ...candidate, providerIds: ids }] });
    }
  }
  return { groups, totalCountKnown: distinctSlots.size <= 1 };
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
  const collator = new Intl.Collator(options.locale ?? 'en-US', { numeric: true, sensitivity: 'base' });
  const releaseTime = (item: T) => item.domain === 'series'
    ? parseTimestamp(item.latestEpisodeAiredAt ?? item.premiereDate, item.year)
    : parseTimestamp(item.premiereDate, item.year);
  const filtered = options.excludeUnreleased
    ? items.filter(item => {
        const ts = releaseTime(item);
        return ts === -Infinity || ts <= now;
      })
    : [...items];
  return filtered.sort((left, right) => {
    const diff = releaseTime(right) - releaseTime(left);
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    if (!Number.isFinite(releaseTime(left)) && Number.isFinite(releaseTime(right))) return 1;
    if (Number.isFinite(releaseTime(left)) && !Number.isFinite(releaseTime(right))) return -1;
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
  const cleaned = path.replaceAll('\\', '/').replace(/\/+/g, '/').trim();
  const prefixed = cleaned.startsWith('/') ? cleaned : '/' + cleaned;
  return prefixed.length > 1 ? prefixed.replace(/\/+$/, '') : prefixed;
}

function urlHasEmbeddedCredentials(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

/**
 * Resolve the effective four-tier network delivery mode by longest sub-path prefix,
 * enforcing credential safety (never 302 with static credentials) and Web CORS fallback.
 */
export function resolveStreamDeliveryRoute(context: StreamRouteContext): {
  mode: StreamDeliveryMode;
  matchedPrefix: string | null;
  downgradedReason?: 'static-credentials' | 'missing-cors' | 'missing-proxy';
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
    if (context.hasStaticCredentials || urlHasEmbeddedCredentials(context.upstreamUrl)) {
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

/**
 * Validate and wrap raw discovered plugin packages into lazy-loaded SourcePlugin descriptors.
 * Ordering is strictly capability-driven (defaultEnabled -> playback -> crossSourceSyncHub -> id)
 * without hardcoding any specific plugin name or protocol.
 */
export function buildDiscoveredSourcePlugins(rawEntries: readonly RawDiscoveredPlugin[]): SourcePlugin[] {
  const plugins: SourcePlugin[] = [];
  for (const raw of rawEntries) {
    const checked = validatePluginManifest(raw.manifest);
    if (!checked.valid || checked.manifest.slot !== 'source' || !checked.manifest.entry) continue;
    const manifest = checked.manifest;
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
