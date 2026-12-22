// @ts-check
import { checkedId, key, record } from '../presentation-cards.mjs';

// Adding the first BoxSet creates the library and starts a scan. The scan
// can save an empty set over the initial links even after POST returns 200.
// Establish the empty set first, then submit its initial links exactly once.
/** @type {import('../playlists.mjs').CollectionWrites} */
export const collectionWrites = {
  stageCreation: sources => !sources.some(row => row.CollectionType === 'boxsets'),
  confirm: confirmCollection,
};

// A collection write queues a second metadata save. Its previous version can
// briefly be visible again, even after a successful HTTP response. Observe the
// user's actual BoxSet twice across that save before allowing another edit.
// Never repeat the write, including a create whose response was lost.
/** @type {import('../playlists.mjs').ConfirmCollection} */
async function confirmCollection({ accountItems, collection, present, absent, initial, get, signal }) {
  const deadline = AbortSignal.timeout(12000);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const path = accountItems + '/' + encodeURIComponent(collection);
  async function observe() {
    const item = await get(path, lifetime);
    if (item.Type !== 'BoxSet' || key(item.Id) !== key(collection)) throw Error('configuration-changed');
    if (initial && (!item.Name || initial.locked && item.Name !== initial.name ||
        item.LockData != null && item.LockData !== initial.locked || item.ChildCount > 0)) throw Error('configuration-changed');
    const missing = new Set(present.map(key));
    const seen = new Set();
    let offset = 0;
    for (;;) {
      // Ids selects a library-wide lookup in Folder.GetItems, bypassing
      // linked children. Walk the parent in ordinary, lightweight pages.
      const params = new URLSearchParams({ ParentId: collection, StartIndex: String(offset), Limit: '40',
        EnableTotalRecordCount: 'true', EnableImages: 'false', EnableUserData: 'false' });
      const page = await get(accountItems + '?' + params, lifetime);
      if (!Array.isArray(page.Items) || (page.StartIndex != null && page.StartIndex !== offset)) throw Error('response');
      if (initial && (page.Items.length || page.TotalRecordCount > 0)) throw Error('configuration-changed');
      for (const raw of page.Items) {
        const id = key(checkedId(record(raw).Id));
        if (seen.has(id)) return;
        seen.add(id);
        if (absent && id === key(absent)) return;
        missing.delete(id);
      }
      offset += page.Items.length;
      const total = page.TotalRecordCount;
      if (total != null && (!Number.isSafeInteger(total) || total < offset)) return;
      if (!absent && !missing.size) break;
      if (total == null ? page.Items.length < 40 : offset === total) break;
      if (!page.Items.length) return;
    }
    if (!missing.size) return typeof item.Etag === 'string' ? item.Etag : '';
  }
  let previous;
  for (const delay of [0, 300, 450, 700, 1100, 1500, 2000]) {
    if (lifetime.aborted) break;
    if (delay) await new Promise(resolve => {
      const wake = () => { clearTimeout(timer); lifetime.removeEventListener('abort', wake); resolve(undefined); };
      const timer = setTimeout(wake, delay);
      lifetime.addEventListener('abort', wake, { once: true });
    });
    if (lifetime.aborted) break;
    try {
      const current = await observe();
      if (lifetime.aborted) break;
      if (current !== undefined && current === previous) return;
      previous = current;
    } catch (reason) {
      if (lifetime.aborted) break;
      if (/** @type {{ status?: number }} */ (reason)?.status !== 404) throw reason;
      previous = undefined;
    }
  }
  throw Error(signal?.aborted ? 'forbidden' : 'configuration-changed');
}
