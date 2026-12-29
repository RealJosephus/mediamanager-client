// @ts-check
import { localize } from './localize.mjs';
import { checkedId, record } from './presentation-cards.mjs';
import labels from './recommendation-labels.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceCardPage} Page */
/** @typedef {{id: string; label?: string; cards: Card[]}} Shelf */
/** @param {Card} card */
const key = card => JSON.stringify([card.id, card.versionId]);

/** Reserve space across shelves before displaying each in its original order.
 * Overlapping editions need only one card in the combined grid.
 * @param {Shelf[]} shelves @param {number} limit @returns {Page} */
export function suggestionPage(shelves, limit) {
  const selected = new Set();
  for (let index = 0; shelves.some(row => row.cards.length > index); index++) {
    for (const { cards } of shelves) {
      if (limit && selected.size === limit) break;
      const card = cards[index];
      if (card) selected.add(key(card));
    }
    if (limit && selected.size === limit) break;
  }
  /** @type {Map<string, Card>} */
  const entries = new Map();
  /** @type {NonNullable<Page['suggestionGroups']>[number][]} */
  const suggestionGroups = [];
  for (const shelf of shelves) {
    const members = new Map();
    for (const card of shelf.cards) {
      const identity = key(card);
      if (!selected.has(identity)) continue;
      if (!entries.has(identity)) entries.set(identity, card);
      members.set(identity, { id: card.id, ...(card.versionId && { versionId: card.versionId }) });
    }
    if (members.size && shelf.label)
      suggestionGroups.push({ id: shelf.id, label: shelf.label, items: [...members.values()] });
  }
  return { entries: [...entries.values()], start: 0, total: entries.size, next: null, suggestionGroups };
}

/** @typedef {{id: string; title: string; path?: string; size: number; params: Record<string, string>;
 * types: string[]; resume?: boolean; latest?: boolean}} Section */
/** @param {{variant: boolean; userId: string; view: View; limit: number; locale?: string;
 * settings: import('../plugin-sdk/src/index.ts').SourceDisplaySettings;
 * get(path: string): Promise<unknown>;
 * map(row: Record<string, any>, kind?: Card['kind'], canHide?: boolean, episodeImages?: boolean): Card | undefined}} input */
export async function libraryShelves({ variant, userId, view, limit, locale, settings, get, map }) {
  const tr = localize(labels, locale ?? 'en-US');
  const items = 'Users/' + encodeURIComponent(checkedId(userId)) + '/Items';
  const descending = { Recursive: 'true', SortOrder: 'Descending' };
  const favorites = { Recursive: 'true', SortBy: 'SortName', SortOrder: 'Ascending', Filters: 'IsFavorite' };
  /** @type {Section[]} */
  const sections = [];
  if (view.kind === 'movies') {
    sections.push(
      { id: 'resume', title: 'Continue watching', size: variant ? 24 : 5, resume: true, types: ['Movie'],
        path: variant ? items + '/Resume' : items,
        params: variant ? { IncludeItemTypes: 'Movie' }
          : { ...descending, IncludeItemTypes: 'Movie', Filters: 'IsResumable', SortBy: 'DatePlayed', CollapseBoxSetItems: 'false' } },
      { id: 'latest', title: 'Recently added', size: variant ? 24 : 18, latest: true, types: ['Movie'],
        params: { IncludeItemTypes: 'Movie' } },
    );
  } else if (view.kind === 'series') {
    sections.push(
      { id: 'resume', title: 'Continue watching', size: variant ? 24 : 5, resume: true, types: ['Episode'],
        path: variant ? items + '/Resume' : items,
        params: variant ? { IncludeItemTypes: 'Episode', IncludeNextUp: 'false' }
          : { ...descending, IncludeItemTypes: 'Episode', Filters: 'IsResumable', SortBy: 'DatePlayed', CollapseBoxSetItems: 'false' } },
      { id: 'next', title: 'Next up', size: variant ? 48 : 24, resume: true, path: 'Shows/NextUp', types: ['Episode'],
        params: variant ? { LegacyNextUp: 'true' } : { EnableResumable: 'false',
          ...(settings.enableRewatching !== undefined && { EnableRewatching: String(settings.enableRewatching) }) } },
      { id: 'latest', title: 'Recently added', size: 30, latest: true, types: ['Episode', 'Series', 'Season'],
        params: { IncludeItemTypes: 'Episode', ...(variant && { GroupItems: 'false' }) } },
    );
  } else if (view.kind === 'music') {
    const history = { ...descending, IncludeItemTypes: 'Audio', Filters: 'IsPlayed' };
    const favoritesByType = variant ? { Recursive: 'true', Filters: 'IsFavorite', SortBy: 'Random' } : favorites;
    sections.push(
      { id: 'latest', title: 'Recently added', size: 24, latest: true, types: ['MusicAlbum', 'Audio'],
        params: variant ? {} : { IncludeItemTypes: 'Audio' } },
      { id: 'recent', title: 'Recently played', size: 12, types: ['Audio'], params: { ...history, SortBy: 'DatePlayed' } },
      { id: 'frequent', title: 'Frequently played', size: 12, types: ['Audio'], params: { ...history, SortBy: 'PlayCount' } },
      { id: 'artists', title: 'Favorite artists', size: 12, types: ['MusicArtist'], path: 'Artists', params: favorites },
      { id: 'albums', title: 'Favorite albums', size: 12, types: ['MusicAlbum'], params: { ...favoritesByType, IncludeItemTypes: 'MusicAlbum' } },
      { id: 'songs', title: 'Favorite songs', size: 12, types: ['Audio'], params: { ...favoritesByType, IncludeItemTypes: 'Audio' } },
    );
  } else {
    const books = view.kind === 'books';
    const types = books ? ['Book', 'AudioBook'] : view.kind === 'music-videos' ? ['MusicVideo'] : ['Movie', 'Series', 'Episode', 'Video'];
    const scope = { IncludeItemTypes: types.join(',') };
    sections.push(
      { id: 'resume', title: books ? 'Continue reading' : 'Continue watching', size: 12, resume: true, types,
        params: { ...scope, ...descending, SortBy: 'DatePlayed', Filters: 'IsResumable' } },
      { id: 'latest', title: 'Recently added', size: 30, latest: true, types, params: { ...scope, GroupItems: 'false' } },
      { id: 'favorites', title: 'Favorites', size: 12, types, params: { ...scope, ...favorites } },
    );
  }
  const shelves = await Promise.all(sections.map(async section => {
    const size = Math.min(section.size, limit || section.size);
    const hidePlayed = section.latest && view.kind !== 'music' && settings.hidePlayedInLatest;
    const params = new URLSearchParams({
      UserId: userId, ParentId: checkedId(view.id), Limit: String(size), ImageTypeLimit: '1',
      EnableImageTypes: 'Primary,Backdrop,Thumb,Banner', EnableTotalRecordCount: 'false', EnableUserData: 'true',
      Fields: 'Overview,ProviderIds,PrimaryImageAspectRatio,MediaSourceCount,CanDownload,DateCreated' +
        (view.kind === 'books' ? ',Chapters' : ''), ...section.params,
      ...(hidePlayed && { IsPlayed: 'false' }),
    });
    const response = await get((section.latest ? items + '/Latest' : section.path ?? items) + '?' + params);
    const rows = section.latest ? response : record(response).Items;
    if (!Array.isArray(rows)) throw Error('response');
    /** @type {Card[]} */
    const cards = [];
    for (const raw of rows) {
      const row = record(raw);
      if (!section.types.includes(row.Type) || row.IsPlaceHolder || row.IsMissing || row.LocationType === 'Virtual') continue;
      const card = map(row, undefined, variant && !!section.resume, !section.resume || settings.useEpisodeImages === true);
      if (card && !card.missing && !(hidePlayed && card.played)) cards.push(card);
      if (cards.length === size) break;
    }
    return { id: section.id, label: tr(section.title), cards };
  }));
  return shelves;
}
