import type { ScopedStorage, SourceFetch, WebFilterCommand, WebFilterState, WebsiteLanguages } from '@mediamanager/plugin-sdk';

export interface FilterServices {
  storage: ScopedStorage;
  fetch?: SourceFetch;
}

const adguard = 'https://filters.adtidy.org/extension/chromium/filters/';
interface Source { id: string; title: string; url: string; languages?: string[] }
function regional(id: number, title: string, tags: string): Source {
  return { id: 'regional-' + id, title, url: adguard + id + '.txt', languages: tags.split(' ') };
}
const sources: Source[] = [
  { id: 'adguard', title: 'AdGuard Base filter', url: adguard + '2.txt' },
  regional(224, 'AdGuard Chinese filter', 'zh'),
  regional(1, 'AdGuard Russian filter', 'ru'),
  regional(6, 'AdGuard German filter', 'de'),
  regional(7, 'AdGuard Japanese filter', 'ja'),
  regional(8, 'AdGuard Dutch filter', 'nl'),
  regional(9, 'AdGuard Spanish/Portuguese filter', 'es pt'),
  regional(13, 'AdGuard Turkish filter', 'tr'),
  regional(16, 'AdGuard French filter', 'fr'),
  regional(23, 'AdGuard Ukrainian filter', 'uk'),
  regional(26, 'AdGuard Italian filter', 'it'),
  regional(27, 'AdGuard Polish filter', 'pl'),
  regional(103, 'Bulgarian list', 'bg'),
  regional(105, 'EasyList Czech and Slovak', 'cs sk'),
  regional(108, 'EasyList Hebrew', 'he'),
  regional(110, 'EasyList Lithuania', 'lt'),
  regional(111, 'Latvian List', 'lv'),
  regional(112, 'Liste AR', 'ar'),
  regional(120, 'AdBlockID', 'id'),
  regional(202, 'EasyList Thailand', 'th'),
  regional(203, 'Hungarian filter', 'hu'),
  regional(214, 'ABPVN List', 'vi'),
  regional(218, 'Estonian List', 'et'),
  regional(227, 'filterslist-KO Classic filter list', 'ko'),
  regional(233, 'Adblock List for Finland', 'fi'),
  regional(235, 'Persian Blocker', 'fa tg ps'),
  regional(243, "Frellwit's Swedish Filter", 'sv'),
  regional(249, "Dandelion Sprout's Nordic Filters", 'no nb nn da is fo'),
  regional(252, "Dandelion Sprout's Serbo-Croatian List", 'sr hr'),
  regional(253, 'IndianList', 'hi'),
  regional(254, 'Macedonian adBlock Filters', 'mk'),
  { id: 'adguardTracking', title: 'AdGuard Tracking Protection filter', url: adguard + '3.txt' },
  { id: 'adguardCookies', title: 'AdGuard Cookie Notices filter', url: adguard + '18.txt' },
  { id: 'easylist', title: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt' },
  { id: 'privacy', title: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
  { id: 'ublock', title: 'uBlock filters', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt' },
];
const cacheKey = 'filter-subscriptions-v1';
const hour = 3600000;
const day = 24 * hour;
const maxRules = 128 * 1024;
interface Entry {
  body: string;
  updated: number;
  checked: number;
  disabled: boolean;
}
type Cache = Map<string, Entry>;

function metadata(body: string) {
  const header = body.slice(0, 2048);
  const title = /^!\s*Title:\s*(.+)$/mi.exec(header)?.[1]?.trim();
  const version = /^!\s*Version:\s*([\w.-]{1,48})\s*$/mi.exec(header)?.[1];
  const expires = /^!\s*Expires:\s*(\d{1,3})\s*(hours?|days?)\b/im.exec(header);
  const period = expires && Number(expires[1]) * (/hour/i.test(expires[2]!) ? hour : day);
  return { title, version, period: period ? Math.min(14 * day, Math.max(hour, period)) : day };
}

function valid(source: Source, body: unknown): body is string {
  return typeof body === 'string' && body.length <= 12 * 1024 * 1024 && !body.includes('\0')
    && metadata(body).title === source.title && /^(?:@@)?\|\|/m.test(body);
}

function checkUserRules(text: string) {
  if (typeof text !== 'string' || text.length > maxRules || new TextEncoder().encode(text).length > maxRules
      || text.includes('\0') || text.split(/[\r\n]/).some(line => line.length > 32768) || /^\s*<|#(?:%|\$%|@%)#|##\+js\(/m.test(text)) {
    throw Error('filters:rules');
  }
  return text.replace(/\r\n?/g, '\n').trim();
}

function combined(cache: Cache, enabled: boolean) {
  if (!enabled) return '';
  const bodies: string[] = [];
  for (const id of [...sources.map(source => source.id), 'user']) {
    const item = cache.get(id);
    if (item && !item.disabled) bodies.push(item.body);
  }
  return bodies.join('\n');
}

/** One manager per native stage. Profiles share the selected lists but never
 * share their hostname exceptions. No downloaded list is evaluated as code. */
export function createContentFilters({ storage, fetch }: FilterServices, signal: AbortSignal,
  compile: (text: string) => Promise<{ ruleCount: number }>, languages: () => Promise<WebsiteLanguages>) {
  let enabled = true, excluded = new Set<string>();
  let selected = new Set<string>();
  function match(tags: readonly string[]) {
    const codes = tags.map(tag => new Intl.Locale(tag).language);
    return new Set(['adguard', ...sources.filter(source =>
      source.languages?.some(code => codes.includes(code))).map(source => source.id)]);
  }
  function visible(source: Source) {
    return !source.languages || selected.has(source.id);
  }
  function wanted(id: string) {
    return enabled && selected.has(id) && !excluded.has(id);
  }
  let cache: Cache = new Map();
  const retry = new Map<string, number>();
  let count = 0, busy = false, failed = false;
  let ready: Promise<void> | undefined;

  function due(item: Entry, id: string) {
    return retry.get(id) ?? item.checked + metadata(item.body).period;
  }

  function state(): WebFilterState {
    const user = cache.get('user');
    let nextCheck = Infinity;
    const items = sources.filter(visible).map(({ id, title, url, languages }) => {
      const item = cache.get(id);
      if (!item && wanted(id)) nextCheck = Math.min(nextCheck, retry.get(id) ?? 0);
      if (enabled && item && !item.disabled) nextCheck = Math.min(nextCheck, due(item, id));
      return { id, title, url, regional: !!languages, automatic: selected.has(id) && !excluded.has(id),
        host: new URL(url).host, checked: item?.checked, updated: item?.updated,
        enabled: !!item && !item.disabled, failed: retry.has(id), version: item && metadata(item.body).version };
    });
    return { count, enabled, nextCheck, busy, failed, sources: items, userRules: user?.body ?? '', userRulesEnabled: !!user && !user.disabled };
  }

  async function restore() {
    try {
      selected = match((await languages()).tags);
      const saved = JSON.parse(await storage.get(cacheKey) ?? '{}');
      enabled = saved?.settings?.enabled !== false;
      if (Array.isArray(saved?.settings?.excluded)) {
        excluded = new Set(sources.filter(source => saved.settings.excluded.includes(source.id)).map(source => source.id));
      }
      signal.throwIfAborted();
      for (const id of [...sources.map(source => source.id), 'user']) {
        const item = saved?.[id];
        if (!item) continue;
        const source = sources.find(entry => entry.id === id);
        try {
          if (!Number.isSafeInteger(item.updated) || (source ? !valid(source, item.body) : !checkUserRules(item.body))) {
            throw Error('Invalid saved filter');
          }
          cache.set(id, { body: item.body, updated: item.updated, disabled: item.disabled === true,
            checked: Math.min(Date.now(), Number.isSafeInteger(item.checked) ? item.checked : item.updated) });
        } catch { failed = true; }
      }
      const text = combined(active(cache), enabled);
      if (text) count = (await compile(text)).ruleCount;
    } catch { failed = true; }
  }

  function active(data: Cache, selection = selected) {
    const entries = new Map(data);
    for (const source of sources) {
      if (source.languages && !selection.has(source.id)) entries.delete(source.id);
    }
    return entries;
  }

  async function publish(next: Cache, on = enabled, skip = excluded, selection = selected) {
    signal.throwIfAborted();
    const text = combined(active(next, selection), on);
    const previous = combined(active(cache), enabled);
    const changed = text !== previous || (text && !count);
    const result = changed ? await compile(text) : undefined;
    try {
      signal.throwIfAborted();
      const settings = !on || skip.size ? { enabled: on, excluded: [...skip] } : undefined;
      if (next.size || settings) await storage.set(cacheKey, JSON.stringify({ ...Object.fromEntries(next), settings }));
      else await storage.delete(cacheKey);
    } catch (reason) {
      if (result && !signal.aborted) await compile(previous);
      throw reason;
    }
    cache = next;
    enabled = on;
    excluded = skip;
    selected = selection;
    if (result) count = result.ruleCount;
  }

  async function download(source: Source) {
    if (!fetch) throw Error('filters:unavailable');
    const reply = await fetch(source.url, { signal });
    if (!reply.ok) throw Error('filters:http:' + reply.status);
    const body = await reply.text();
    if (reply.redirected || !valid(source, body)) throw Error('filters:invalid:' + source.id);
    const now = Date.now();
    const previous = cache.get(source.id);
    return { body, checked: now, updated: previous?.body === body ? previous.updated : now, disabled: false };
  }

  async function refresh(selected: Source[]) {
    // Successful lists can advance even if a different server is offline.
    const next = new Map(cache);
    const changed: string[] = [];
    let failure: unknown;
    for (const source of selected) {
      signal.throwIfAborted();
      try {
        next.set(source.id, await download(source));
        changed.push(source.id);
      } catch (reason) {
        retry.set(source.id, Date.now() + hour);
        failure ??= reason;
      }
    }
    if (changed.length) {
      try {
        const skip = new Set(excluded);
        for (const id of changed) skip.delete(id);
        await publish(next, enabled, skip);
        for (const id of changed) retry.delete(id);
      } catch (reason) {
        for (const id of changed) retry.set(id, Date.now() + hour);
        throw reason;
      }
    }
    if (failure) throw failure;
  }

  async function change(command: WebFilterCommand) {
    const next = new Map(cache);
    if (command.kind === 'protection' && typeof command.enabled === 'boolean') return publish(next, command.enabled);
    if (command.kind === 'refresh') {
      if (!enabled) return;
      return refresh(sources.filter(visible).filter(({ id }) => {
        const item = cache.get(id);
        if (!item) return wanted(id) && (!command.dueOnly || (retry.get(id) ?? 0) <= Date.now());
        return !item.disabled && (!command.dueOnly || due(item, id) <= Date.now());
      }));
    }
    if (command.kind === 'edit') {
      const body = checkUserRules(command.rules);
      if (body) next.set('user', { body, updated: Date.now(), checked: Date.now(), disabled: cache.get('user')?.disabled ?? false });
      else next.delete('user');
      return publish(next);
    }
    if (command.kind === 'protection') throw Error('filters:unknown');
    const source = sources.find(item => item.id === command.id && visible(item));
    if (source && command.kind === 'subscribe' && !cache.has(command.id)) return refresh([source]);
    const item = cache.get(command.id);
    if (!item) throw Error('filters:unknown');
    if (source && command.kind === 'remove') next.delete(command.id);
    else if (command.kind === 'enable' && typeof command.enabled === 'boolean') {
      next.set(command.id, { ...item, disabled: !command.enabled });
    } else throw Error('filters:unknown');
    const skip = new Set(excluded);
    if (command.kind === 'remove' && selected.has(command.id)) skip.add(command.id);
    await publish(next, enabled, skip);
    if (command.kind === 'remove') retry.delete(command.id);
  }

  return async (command?: WebFilterCommand) => {
    await (ready ??= restore());
    signal.throwIfAborted();
    if (busy) {
      if (!command) return state();
      throw Error('filters:busy');
    }
    busy = true;
    try {
      const current = match((await languages()).tags);
      if (current.size !== selected.size || [...current].some(id => !selected.has(id))) {
        await publish(cache, enabled, excluded, current);
      }
      if (command) {
        await change(command);
        failed = false;
      }
    } catch (reason) {
      failed = true;
      throw reason;
    } finally { busy = false; }
    return state();
  };
}
