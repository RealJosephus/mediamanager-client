// @ts-check
import { localize } from './localize.mjs';
import { checkedId, record } from './presentation-cards.mjs';
import labels from './recommendation-labels.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('./library-suggestions.mjs').Shelf} Shelf */
const reasons = new Map([
  ['SimilarToRecentlyPlayed', 'Because you watched {name}'],
  ['SimilarToLikedItem', 'Because you like {name}'],
  ['HasDirectorFromRecentlyPlayed', 'Directed by {name}'],
  ['HasLikedDirector', 'Directed by {name}'],
  ['HasActorFromRecentlyPlayed', 'Starring {name}'],
  ['HasLikedActor', 'Starring {name}'],
]);

/** @param {{variant: boolean; userId: string; viewId: string; limit: number; locale?: string; hidePlayed: boolean;
 *   get(path: string): Promise<unknown>; map(row: Record<string, any>): Card | undefined}} input
 * @returns {Promise<Shelf[]>} */
export async function movieRecommendationShelves({ variant, userId, viewId, limit, locale, hidePlayed, get, map }) {
  // Neither endpoint offers a continuation. Budget after deduplication so
  // a film in several groups does not crowd out later distinct results.
  const categories = Math.min(6, limit || 6);
  const size = Math.min(variant ? 12 : 20, limit || Infinity);
  const params = new URLSearchParams({
    UserId: checkedId(userId), CategoryLimit: String(categories), ItemLimit: String(size),
    Fields: 'PrimaryImageAspectRatio,ProviderIds,Overview,CanDownload,MediaSourceCount',
    ImageTypeLimit: '1', EnableImageTypes: 'Primary,Backdrop,Banner,Thumb',
  });
  if (variant) params.set('GroupProgramsBySeries', 'true');
  else params.set('ParentId', checkedId(viewId));
  const response = await get('Movies/Recommendations?' + params);
  if (!Array.isArray(response) || response.length > categories) throw new Error('response');
  const tr = localize(labels, locale ?? 'en-US');
  /** @type {Shelf[]} */
  const shelves = [];
  /** @type {Map<string, number>} */
  const occurrences = new Map();
  for (const raw of response) {
    const group = record(raw);
    if (!Array.isArray(group.Items) || group.Items.length > size) throw new Error('response');
    const template = reasons.get(group.RecommendationType);
    const name = typeof group.BaselineItemName === 'string' ? group.BaselineItemName.trim() : '';
    const cards = [];
    for (const value of group.Items) {
      const card = map(record(value));
      if (!card || card.missing || hidePlayed && card.played || !['movie', 'trailer', 'program'].includes(card.kind)) continue;
      cards.push(card);
    }
    // Unknown future groups still contribute visible cards, without a fabricated reason.
    if (!cards.length) continue;
    if (!template || !name) { shelves.push({ id: '', cards }); continue; }
    const label = tr(template, { name });
    // One person can be both actor and director. Some releases repeat a category id.
    const category = group.CategoryId;
    const identity = JSON.stringify([group.RecommendationType,
      typeof category === 'string' && category.trim() || Number.isSafeInteger(category) ? category : name]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    shelves.push({ id: identity + '/' + occurrence, label, cards });
  }
  return shelves;
}
