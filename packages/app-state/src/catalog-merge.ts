import {
  mergeCatalogEntries, resolveCardPresentation, resolveDetailTarget,
  type CatalogCandidate, type ConnectionSlot, type MergedMediaGroup,
} from '@mediamanager/host-core';
import type { SourceCatalogEntry } from '@mediamanager/plugin-sdk';
import type { MergedCatalogEntry, MergedSourceRef } from './library.ts';
import type { CatalogCard } from './home.ts';

type VideoDomain = MergedCatalogEntry['domain'];

export function videoCandidate(entry: SourceCatalogEntry, domain: VideoDomain, slot: ConnectionSlot): CatalogCandidate {
  return {
    slotId: slot.slotId, itemId: entry.id, domain, playable: slot.playable,
    title: entry.title, episodeOrder: entry.episodeOrder, titleLanguage: entry.titleLanguage,
    overviewLanguage: entry.overviewLanguage, year: entry.year, premiereDate: entry.premiereDate,
    latestEpisodeAiredAt: entry.latestEpisodeAiredAt, overview: entry.overview, posterUrl: entry.posterUrl,
    providerIds: entry.providerIds,
  };
}

export function videoGroup(group: MergedMediaGroup, priorityOrder: readonly string[],
  slotFor: (slotId: string) => ConnectionSlot | undefined): MergedCatalogEntry {
  const domain = group.domain;
  if (domain !== 'movie' && domain !== 'series') throw new Error('unsupported');
  const card = resolveCardPresentation(group, priorityOrder);
  const detail = resolveDetailTarget(group, priorityOrder);
  const cardSlot = slotFor(card.slotId);
  const toRef = (source: CatalogCandidate): MergedSourceRef => {
    const slot = slotFor(source.slotId);
    return {
      slotId: source.slotId,
      pluginId: slot?.pluginId ?? '',
      serverName: slot?.serverName ?? source.slotId,
      username: slot?.username,
      title: source.title,
      ...source.episodeOrder && { episodeOrder: source.episodeOrder },
      itemId: source.itemId,
      playable: source.playable,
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
    latestEpisodeAiredAt: card.latestEpisodeAiredAt ?? detail.target.latestEpisodeAiredAt,
    overview: card.overview || detail.target.overview || '',
    posterUrl: card.posterUrl ?? detail.target.posterUrl,
    providerIds: group.providerIds,
    cardSlotId: card.slotId,
    cardServerName: cardSlot?.serverName ?? card.slotId,
    targetSlotId: detail.target.slotId,
    targetItemId: detail.target.itemId,
    playable: !detail.metadataOnlyFallback,
    metadataOnlyFallback: detail.metadataOnlyFallback,
    playableSources: detail.playableAlternatives.map(toRef),
    allSources: group.sources.map(toRef),
  };
}

function identity(domain: string, slot: string, item: string) {
  return JSON.stringify([domain, slot, item]);
}

// Combine only the loaded results of the user's query. A scoped search must
// never fetch another account, even to fill in a better poster or title.
export function mergeCatalogCards(entries: CatalogCard[], order: readonly string[]): CatalogCard[] {
  const slots = new Map<string, ConnectionSlot>();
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
    } else if (card.kind === 'series' || card.kind === 'movie' && card.playable) {
      candidates.push(videoCandidate(card, card.kind, slot));
    } else continue;
    slots.set(slot.slotId, slot);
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
      const merged = videoGroup(group, order, id => slots.get(id));
      winner = { ...byItem.get(identity(group.domain, merged.targetSlotId, merged.targetItemId))!, merged };
    }
    keys.forEach((key, index) => replacements.set(byItem.get(key)!, index === 0 ? winner : null));
  }
  return entries.flatMap(entry => replacements.has(entry) ? replacements.get(entry) ?? [] : entry);
}
