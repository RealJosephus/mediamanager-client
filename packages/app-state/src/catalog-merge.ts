import {
  mergeCatalogEntries, releaseTimestamp, resolveCardPresentation, resolveDetailTarget,
  type CatalogCandidate, type ConnectionSlot, type MergedMediaGroup,
} from '@mediamanager/host-core';
import { createMediaCollator } from '@mediamanager/i18n';
import type { SourceCatalogEntry, SourceLibrarySort, SourceMediaCard } from '@mediamanager/plugin-sdk';
import type { MergedCatalogEntry, MergedSourceRef } from './library.ts';
import type { CatalogCard } from './home.ts';

type VideoDomain = MergedCatalogEntry['domain'];

// Project only layout data into the catalog index, even for an untyped plugin.
export function catalogOrder(order: SourceCatalogEntry['episodeOrder']): SourceCatalogEntry['episodeOrder'] {
  switch (order?.kind) {
    case 'group': return typeof order.id === 'string' && order.id.trim() ? { kind: 'group', id: order.id.trim() } : undefined;
    case 'aired': case 'absolute': case 'dvd': case 'digital': case 'storyArc': case 'production': case 'tv':
      return { kind: order.kind };
    default: return undefined;
  }
}

export function videoCandidate(entry: SourceCatalogEntry | SourceMediaCard, domain: VideoDomain,
  slot: Pick<ConnectionSlot, 'slotId' | 'playable' | 'playbackAllowed'>): CatalogCandidate {
  const restricted = slot.playable && slot.playbackAllowed === false;
  return {
    slotId: slot.slotId, itemId: entry.id, domain, playable: slot.playable && !restricted,
    ...restricted && { restricted: true },
    ...slot.playable && 'kind' in entry && entry.kind === domain && { mediaCard: entry },
    title: entry.title, episodeOrder: domain === 'series' ? catalogOrder(entry.episodeOrder) : undefined, titleLanguage: entry.titleLanguage,
    overviewLanguage: entry.overviewLanguage, year: entry.year, premiereDate: entry.premiereDate,
    latestEpisodeAiredAt: entry.latestEpisodeAiredAt, overview: entry.overview, posterUrl: entry.posterUrl,
    providerIds: entry.providerIds,
  };
}

export function videoGroup(group: MergedMediaGroup, priorityOrder: readonly string[],
  slotFor: (slotId: string) => Pick<ConnectionSlot, 'pluginId' | 'serverName' | 'username'> | undefined,
  scopeFor?: (slotId: string) => string | undefined): MergedCatalogEntry {
  const domain = group.domain;
  if (domain !== 'movie' && domain !== 'series') throw new Error('unsupported');
  const card = resolveCardPresentation(group, priorityOrder);
  const detail = resolveDetailTarget(group, priorityOrder);
  const cardSlot = slotFor(card.slotId);
  const toRef = (source: CatalogCandidate): MergedSourceRef => {
    const slot = slotFor(source.slotId);
    const catalogScope = scopeFor?.(source.slotId);
    return {
      slotId: source.slotId,
      ...catalogScope !== undefined && { catalogScope },
      pluginId: slot?.pluginId ?? '',
      serverName: slot?.serverName ?? source.slotId,
      username: slot?.username,
      title: source.title,
      ...source.episodeOrder && { episodeOrder: source.episodeOrder },
      itemId: source.itemId,
      playable: source.playable,
      ...source.restricted && { restricted: true },
    };
  };
  return {
    key: group.key,
    domain,
    title: card.title,
    titleLanguage: card.titleLanguage,
    overviewLanguage: card.overview ? card.overviewLanguage : detail.target.overviewLanguage,
    year: card.year ?? detail.target.year,
    premiereDate: card.premiereDate ?? detail.target.premiereDate,
    latestEpisodeAiredAt: card.latestEpisodeAiredAt ?? detail.target.latestEpisodeAiredAt
      ?? group.sources.find(source => source.latestEpisodeAiredAt)?.latestEpisodeAiredAt,
    overview: card.overview || detail.target.overview || '',
    posterUrl: card.posterUrl ?? detail.target.posterUrl,
    providerIds: group.providerIds,
    cardSlotId: card.slotId,
    cardServerName: cardSlot?.serverName ?? card.slotId,
    targetSlotId: detail.target.slotId,
    targetItemId: detail.target.itemId,
    ...detail.target.mediaCard && { mediaCard: detail.target.mediaCard },
    playable: detail.target.playable,
    metadataOnlyFallback: detail.metadataOnlyFallback,
    playableSources: detail.playableAlternatives.map(toRef),
    allSources: group.sources.map(toRef),
  };
}

function identity(domain: string, slot: string, item: string) {
  return JSON.stringify([domain, slot, item]);
}

// Each server sorts its own page. Interleave loaded pages without using account priority
// as a substitute for a date, or changing the selected playback source of a merged card.
export function orderCatalogCards(entries: CatalogCard[], sort: SourceLibrarySort | undefined, descending = false,
  titles = createMediaCollator()) {
  if (!sort || sort === 'order' || sort === 'random') return entries;
  const byName = (a: CatalogCard, b: CatalogCard) => titles.compare(a.card.title, b.card.title);
  if (sort === 'title') return [...entries].sort((a, b) => descending ? byName(b, a) : byName(a, b));
  const now = Date.now();
  const rows = entries.map(entry => {
    const { card } = entry;
    if (sort === 'rating') return { entry, value: card.communityRating };
    if (sort === 'year') return { entry, value: card.year };
    if (sort === 'duration') return { entry, value: card.duration || undefined };
    const time = sort === 'release' ? releaseTimestamp({
      year: card.year ?? entry.merged?.year,
      premiereDate: card.premiereDate ?? entry.merged?.premiereDate,
      latestEpisodeAiredAt: card.latestEpisodeAiredAt ?? entry.merged?.latestEpisodeAiredAt,
    }, card.kind === 'series', now) : Date.parse((sort === 'date-added' ? card.dateAdded : card.activityAt) ?? '');
    return { entry, value: Number.isFinite(time) ? time : undefined };
  });
  rows.sort((a, b) => {
    if (a.value === b.value) return byName(a.entry, b.entry);
    if (a.value === undefined) return 1;
    if (b.value === undefined) return -1;
    return descending ? b.value - a.value : a.value - b.value;
  });
  return rows.map(row => row.entry);
}

// Combine only the loaded results of the user's query. A scoped search must
// never fetch another account, even to fill in a better poster or title.
export function mergeCatalogCards(entries: CatalogCard[], order: readonly string[], options?: { duplicates?: boolean }): CatalogCard[] {
  // A duplicate search targets individual copies. Combining them by provider
  // id here would hide the copies and change which item opens for editing.
  if (options?.duplicates) return entries;
  const slots = new Map<string, ConnectionSlot>();
  const scopes = new Map<string, string | undefined>();
  const byItem = new Map<string, CatalogCard>();
  const versions = new Set<string>();
  const candidates: CatalogCandidate[] = [];
  for (const entry of entries) {
    const { card, slot } = entry;
    if (!slot.playable || slot.isApiKeyAdmin || !slot.enabled || card.missing || !card.providerIds) continue;
    if (card.kind === 'artist' || card.kind === 'album' || card.kind === 'track') {
      if (!slot.capabilities.includes('music') || card.kind === 'track' && !card.playable) continue;
      candidates.push({ domain: card.kind, slotId: slot.slotId, itemId: card.id, title: card.title,
        playable: true, providerIds: card.providerIds });
    } else if (card.kind === 'series' || card.kind === 'movie' && (card.playable || slot.playbackAllowed === false)) {
      candidates.push(videoCandidate(card, card.kind, slot));
    } else continue;
    slots.set(slot.slotId, slot);
    scopes.set(slot.slotId, entry.catalogScope);
    const key = identity(card.kind, slot.slotId, card.id);
    // A row naming distinct cuts of the same item carries independent progress.
    if (byItem.has(key)) versions.add(key);
    byItem.set(key, entry);
  }
  if (slots.size < 2) return entries;
  const replacements = new Map<CatalogCard, CatalogCard | null>();
  for (const group of mergeCatalogEntries(candidates).groups) {
    const accounts = new Set(group.sources.map(source => source.slotId));
    if (accounts.size < 2) continue;
    const keys = group.sources.map(source => identity(group.domain, source.slotId, source.itemId));
    if (keys.some(key => versions.has(key))) continue;
    let winner: CatalogCard;
    if (group.domain === 'artist' || group.domain === 'album' || group.domain === 'track') {
      // Repeated releases within a single account must remain individually addressable.
      if (accounts.size !== group.sources.length) continue;
      const musicSources = resolveDetailTarget(group, order).playableAlternatives
        .map(source => byItem.get(identity(group.domain, source.slotId, source.itemId))!);
      winner = { ...musicSources[0]!, musicSources };
    } else {
      const merged = videoGroup(group, order, id => slots.get(id), id => scopes.get(id));
      const owner = byItem.get(identity(group.domain, merged.targetSlotId, merged.targetItemId))!;
      const copies = keys.map(key => byItem.get(key)!.card);
      const premiereDate = owner.card.premiereDate ?? copies.find(card => card.premiereDate)?.premiereDate;
      const communityRating = owner.card.communityRating ?? copies.find(card => card.communityRating !== undefined)?.communityRating;
      const dateAdded = copies.reduce<string | undefined>((latest, item) => item.dateAdded &&
        (!latest || Date.parse(item.dateAdded) > Date.parse(latest)) ? item.dateAdded : latest, undefined);
      const presentation = merged.cardSlotId === merged.targetSlotId ? {} : {
        title: merged.title, titleLanguage: merged.titleLanguage, posterUrl: merged.posterUrl ?? owner.card.posterUrl,
      };
      winner = { ...owner, card: { ...owner.card, ...presentation, premiereDate, dateAdded, communityRating }, merged };
    }
    keys.forEach((key, index) => replacements.set(byItem.get(key)!, index === 0 ? winner : null));
  }
  return entries.flatMap(entry => replacements.has(entry) ? replacements.get(entry) ?? [] : entry);
}
