import type { SourceCardPage, SourceMediaCard } from '@mediamanager/plugin-sdk';
import type { CatalogCard } from './home.ts';

type Item = Pick<SourceMediaCard, 'id' | 'versionId'>;
const identity = (item: Item) => JSON.stringify([item.id, item.versionId]);
const validItem = (item: Item) => item && typeof item.id === 'string' && !!item.id.trim()
  && (item.versionId === undefined || typeof item.versionId === 'string' && !!item.versionId.trim());

/** Groups may reorder existing entries. They cannot introduce new cards or editions. */
export function checkSuggestionGroups(page: SourceCardPage) {
  const groups = page.suggestionGroups;
  if (groups === undefined) return;
  if (!Array.isArray(groups) || page.next !== null || (page.start ?? 0) !== 0 || !Array.isArray(page.entries)
    || !page.entries.every(validItem)) throw Error('response');
  const entries = new Set(page.entries.map(identity));
  if (entries.size !== page.entries.length) throw Error('response');
  const ids = new Set<string>();
  for (const group of groups) {
    if (!group || typeof group.id !== 'string' || !group.id.trim() || ids.has(group.id)
      || typeof group.label !== 'string' || !group.label.trim() || !Array.isArray(group.items)
      || !group.items.length || group.items.length > entries.size) throw Error('response');
    ids.add(group.id);
    const seen = new Set<string>();
    for (const item of group.items) {
      if (!validItem(item)) throw Error('response');
      const key = identity(item);
      if (!entries.has(key) || seen.has(key)) throw Error('response');
      seen.add(key);
    }
  }
}

export function suggestionChoices(sourceId: string, page: SourceCardPage, cards: readonly CatalogCard[], scope?: string) {
  if (!page.suggestionGroups?.length) return [];
  const byVersion = new Map(cards.map(entry => [identity(entry.card), entry]));
  return page.suggestionGroups.map(group => ({
    value: JSON.stringify([sourceId, group.id]),
    label: scope ? group.label + ' · ' + scope : group.label,
    entries: group.items.map(item => byVersion.get(identity(item))!),
  }));
}
