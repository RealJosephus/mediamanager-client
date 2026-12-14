import { workspaceMessage, localize, localTimestamp } from './localize.mjs';
import messages from './subscriptions-labels.mjs';
// Rule text is fetched only for subscriptions chosen by the user. Cached data
// is workspace-wide and contains no visited URLs or profile exceptions.
const sources = [
  { id: 'easylist', title: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt', header: 'EasyList' },
  { id: 'privacy', title: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt', header: 'EasyPrivacy' },
  { id: 'ublock', title: 'uBlock filters', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt', header: 'uBlock filters' },
];
const cacheKey = 'filter-subscriptions-v1';
const day = 86400000;
const retry = 3600000;

function valid(source, body) {
  return typeof body === 'string' && body.length <= 12 * 1024 * 1024 && !body.includes('\0')
    && body.slice(0, 2048).split(/\r?\n/).some(line => line.trim() === '! Title: ' + source.header)
    && body.split(/\r?\n/).some(line => line.startsWith('||') || line.startsWith('@@||'));
}

function lists(cache) {
  return sources.filter(item => Object.hasOwn(cache, item.id)).map(item => cache[item.id].body).join('\n');
}

export async function subscriptions(context) {
  const tr = localize(messages, context.locale);
  const { storage, webEngine: engine } = context;
  if (!engine.setFilterRules || !engine.setDomainShields) return;
  let cache = {}, count = 0, busy = false, failure = '', next = 0, closed = false;
  function schedule() {
    const dates = Object.values(cache).map(item => item.updated + day);
    next = dates.length ? Math.min(...dates) : Infinity;
  }

  async function change(ids, remove) {
    if (busy) throw workspaceMessage(tr('A subscription is already updating'));
    busy = true;
    failure = '';
    try {
      const updated = { ...cache };
      for (const id of ids) {
        const source = sources.find(item => item.id === id);
        if (!source) throw workspaceMessage(tr('Unknown filter subscription'));
        if (remove) {
          delete updated[id];
          continue;
        }
        if (!context.fetch) throw workspaceMessage(tr('Subscription downloads unavailable'));
        const reply = await context.fetch(source.url);
        if (!reply.ok) throw workspaceMessage(source.title + ' · HTTP ' + reply.status);
        const body = await reply.text();
        if (!valid(source, body)) throw workspaceMessage(tr('Invalid response for {name}', { name: source.title }));
        updated[id] = { body, updated: Date.now() };
        if (closed) return;
      }
      if (closed) return;
      const result = await engine.setFilterRules(lists(updated));
      try {
        if (Object.keys(updated).length) await storage.set(cacheKey, JSON.stringify(updated));
        else await storage.delete(cacheKey);
      } catch (reason) {
        await engine.setFilterRules(lists(cache));
        throw reason;
      }
      count = result.ruleCount;
      cache = updated;
      schedule();
    } catch (reason) {
      failure = reason?.name === 'WorkspaceMessage' ? reason.message : tr('Could not update filters');
      next = Date.now() + retry;
      throw reason;
    } finally { busy = false; }
  }

  try {
    const saved = JSON.parse(await storage.get(cacheKey) ?? '{}');
    for (const source of sources) {
      const item = saved?.[source.id];
      if (item && valid(source, item.body) && Number.isSafeInteger(item.updated)) cache[source.id] = item;
    }
    if (Object.keys(cache).length) count = (await engine.setFilterRules(lists(cache))).ruleCount;
    schedule();
  } catch {
    failure = tr('Could not update filters');
    next = Date.now() + retry;
  }

  return {
    tick() {
      if (!closed && !busy && Date.now() >= next && Object.keys(cache).length) {
        void change(Object.keys(cache), false).catch(() => {});
      }
    },
    async update(id, remove) {
      if (remove && !id) throw workspaceMessage(tr('Choose a subscription'));
      await change(id ? [id] : Object.keys(cache), remove);
    },
    snapshot() {
      return { busy, failure, count, sources: sources.map(source => ({
        id: source.id, title: source.title, url: source.url, updated: cache[source.id]?.updated,
      })) };
    },
    close() { closed = true; },
  };
}

export function subscriptionPanel(filters, preferences) {
  const tr = localize(messages, preferences.locale);
  const button = (id, label, payload, extra) => ({ id, label, payload, ...extra });
  const actions = [], rows = [];
  const { count, sources, failure, busy } = filters;
  const title = busy ? tr('Updating filters…') : tr('Content filters · {count} rules', { count: count.toLocaleString(preferences.formatLocale ?? preferences.locale) });
  actions.push(button('subscription', tr('Update now'), {}, { disabled: busy || !sources.some(source => source.updated) }));
  if (failure) rows.push({ key: 'error', title: tr('Could not update filters'), detail: failure === tr('Could not update filters') ? '' : failure, actions: [] });
  for (const item of sources) {
    const { id, updated } = item;
    const action = updated ? button('subscription', tr('Unsubscribe'), { id, remove: true }, { disabled: busy }) :
      button('subscription', tr('Subscribe'), { id }, { disabled: busy, confirmation: tr('Download {title} from {host} and check for updates daily while this workspace is open? This applies to every profile in this workspace.',
        { title: item.title, host: new URL(item.url).host }) });
    rows.push({ key: id, title: item.title, detail: updated ? item.url + ' · ' + tr('Updated {time}', { time: localTimestamp(updated, preferences) }) : item.url,
      actions: [action] });
  }
  return { title, actions, rows };
}
