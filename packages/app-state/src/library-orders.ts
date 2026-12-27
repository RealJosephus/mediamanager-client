import type { SourceLibrarySort, SourcePresentation } from '@mediamanager/plugin-sdk';

export type LibraryOrder = { sort: SourceLibrarySort; descending: boolean };
export type LibraryOrders = Record<string, LibraryOrder>;
export type OrderedPresentation = SourcePresentation & { libraryOrders?: LibraryOrders; catalogScope?: string };

// Each storage scope already belongs to one server account. A combined category
// has its own choice and never overwrites the order of its member libraries.
export function orderKey(viewId: string, category?: 'movies' | 'series') {
  return category ? 'category:' + category : 'view:' + viewId;
}

export function selectedOrder(items: readonly { model: OrderedPresentation }[], key: string) {
  for (const { model } of items) {
    const saved = model.libraryOrders?.[key];
    if (saved) return saved;
  }
}

export function libraryOrders(value: unknown): LibraryOrders {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: LibraryOrders = {};
  for (const [key, order] of Object.entries(value)) {
    if (!(key.startsWith('view:') || key === 'category:movies' || key === 'category:series')) continue;
    if (typeof order?.descending !== 'boolean' || !['title', 'date-added', 'release', 'year', 'rating', 'recent', 'duration'].includes(order.sort)) continue;
    result[key] = { sort: order.sort, descending: order.descending };
  }
  return result;
}
