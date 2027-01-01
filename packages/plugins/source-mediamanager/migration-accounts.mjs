// @ts-check
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceConnectionPage} Page */
/** @typedef {import('../../plugin-sdk/src/index.ts').ConnectionBlock} Block */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */
/** @typedef {{id:string,name:string}} Account */
/** @typedef {() => Page} Back */
/** @typedef {(title:string, lines:(string|Block)[], fields:Field[], next:string,
 * submit:(values:Values) => Page, back?:Back) => Page} Display */

// Navigation and search never select a login. Preserve the exact result
// page for Back, and accept a choice only from that page's visible rows.
/** @param {{ accounts:Account[], note:string, label:(account:Account)=>string, tr:(key:string)=>string,
 * display:Display, back?:Back, choose:(account:Account, previous:Back)=>Page }} options */
export function chooseEmbyAccount({ accounts, note, label, tr, display, back, choose }) {
  /** @param {string} filter @param {number} start @returns {Page} */
  function find(filter, start) {
    const text = filter.toLowerCase();
    const matches = text ? accounts.filter(a => a.name.toLowerCase().includes(text) || a.id.toLowerCase().includes(text)) : accounts;
    const items = matches.slice(start, start + 32);
    return display('Choose an Emby account', [note, matches.length ?
      (start + 1) + '–' + (start + items.length) + ' / ' + matches.length : tr('No matching accounts.')], [
      { kind: 'text', id: 'filter', label: tr('Search by name or ID'), defaultValue: filter },
      { kind: 'select', id: 'target', label: tr('Choose an Emby account'), required: true,
        defaultValue: 'search', options: [{ value: 'search', label: tr('Search by name or ID') },
          ...start ? [{ value: 'previous', label: tr('Previous page') }] : [],
          ...start + items.length < matches.length ? [{ value: 'next', label: tr('Next page') }] : [],
          ...items.map(account => ({ value: account.id, label: label(account) }))] },
    ], 'Continue', values => {
      const next = typeof values.filter === 'string' ? values.filter.trim() : '';
      if (next !== filter || values.target === 'search') return find(next, 0);
      if (values.target === 'previous' && start) return find(filter, start - 32);
      if (values.target === 'next' && start + items.length < matches.length) return find(filter, start + 32);
      const target = items.find(a => a.id === values.target);
      if (!target) throw Error('invalid-setting');
      return choose(target, () => find(filter, start));
    }, back);
  }
  return find('', 0);
}

// Keep the schema bounded even if both installations have thousands of
// users. Only the selected IDs survive a page change. A name is a hint,
// never authority to move a person's history to another account.
/** @param {{ users:Account[], accounts:Account[], prior:Values, retry:boolean, note:string,
 * clean:(value:string)=>string, tr:(key:string)=>string, display:Display, back?:Back,
 * finish:(back:Back, selections:Record<string,string>)=>Page }} options */
export function reviewEmbyAccounts({ users, accounts, prior, retry, note, clean, tr, display, back, finish }) {
  const size = 12, count = Math.ceil(users.length / size);
  const byId = new Map(accounts.map(a => [a.id, a]));
  if (!count || users.length > accounts.length || byId.size !== accounts.length ||
    new Set(users.map(u => u.id)).size !== users.length) throw Error('response');
  /** @type {Map<string, Account[]>} */
  const named = new Map();
  for (const account of accounts) {
    const matches = named.get(account.name) ?? [];
    if (matches.length < 8) matches.push(account);
    named.set(account.name, matches);
  }
  /** @param {Account} account */
  const label = account => clean(account.name) + ' · ' + clean(account.id);
  /** @param {Account} account */
  const option = account => ({ value: account.id, label: label(account) });
  /** @type {Record<string, string>} */
  const saved = {};
  users.forEach((user, i) => {
    const key = 'user' + i, value = prior[key];
    if (typeof value === 'string' && byId.has(value)) saved[key] = value;
    else if (byId.get(user.id)?.name === user.name) saved[key] = user.id;
  });
  /** @param {number} index @param {string} [warning] @returns {Page} */
  function edit(index, warning = '') {
    const start = index * size, group = users.slice(start, start + size);
    const final = index + 1 === count;
    /** @type {Field[]} */
    const fields = group.map((user, offset) => {
      const key = 'user' + (start + offset), current = byId.get(saved[key] ?? '');
      const hints = named.get(user.name) ?? [];
      const more = accounts.length > 64;
      const choices = new Set([...(current ? [current] : []), ...hints, ...more ? [] : accounts]);
      return { kind: 'select', id: key, label: label(user) + ' → Emby', required: true,
        ...current ? { defaultValue: current.id } : more ? { defaultValue: 'search' } : {},
        options: [...current || more ? [] : [{ value: 'choose', label: tr('Choose an Emby account'), disabled: true }],
          ...Array.from(choices, option), ...more ? [{ value: 'search', label: tr('Find another Emby account') }] : []] };
    });
    const lines = [tr('Account settings') + ' · ' + (index + 1) + ' / ' + count, note];
    return display('Account settings', warning ? [{ kind: 'warning', text: warning }, ...lines] : lines,
      fields, final ? 'Review' : 'Next page', values => {
        let search = -1;
        fields.forEach(({ id, options }, offset) => {
          const value = values[id];
          if (typeof value !== 'string' || !options?.some(o => !o.disabled && o.value === value)) throw Error('invalid-setting');
          if (value !== 'search') saved[id] = value;
          else if (search < 0) search = offset;
        });
        const user = group[search];
        if (user) return chooseEmbyAccount({ accounts, note: label(user), label, tr, display, back: () => edit(index),
          choose(target) {
            saved['user' + (start + search)] = target.id;
            return edit(index);
          } });
        /** @type {Map<string, Account>} */
        const used = new Map();
        for (let i = 0; i < start + group.length; i++) {
          const target = saved['user' + i], source = users[i];
          if (!target || !source) throw Error('invalid-setting');
          const other = used.get(target);
          if (other) return edit(index, tr('Choose a different Emby account for each person.') +
            '\n' + label(other) + '\n' + label(source));
          used.set(target, source);
        }
        return final ? finish(() => edit(index), { ...saved }) : edit(index + 1);
      }, index ? () => edit(index - 1) : back);
  }
  if (retry && new Set(Object.values(saved)).size === users.length) return finish(() => edit(count - 1), { ...saved });
  return edit(0);
}

// A response can be lost after the server accepted a batch. Start the
// entire map again on retry and never treat an upload as execution.
/** @param {string} id @param {string[][]} pairs @param {AbortSignal} signal
 * @param {(body:object, signal:AbortSignal) => Promise<any>} send
 * @returns {Promise<{cursor:string, problem?:never}|{problem:string, cursor?:never}>} */
export async function uploadEmbyAccounts(id, pairs, signal, send) {
  /** @type {string|undefined} */
  let cursor;
  for (let start = 0; start < pairs.length; start += 512) {
    const batch = pairs.slice(start, start + 512);
    let result;
    try {
      result = await send({ action: 'accounts', id, pairs: batch, ...cursor && { cursor } }, signal);
    } catch (error) {
      if (signal.aborted || error instanceof Error && ['forbidden', 'unauthorized', 'address'].includes(error.message)) throw error;
      return { problem: 'interrupted' };
    }
    if (result?.problem) return { problem: String(result.problem) };
    if (result?.id !== id || result.accepted !== start + batch.length ||
        typeof result.cursor !== 'string' || !/^[0-9a-f-]{36}$/.test(result.cursor) ||
        result.cursor === cursor || result.state || result.plan) throw Error('response');
    cursor = result.cursor;
  }
  if (!cursor) throw Error('invalid-setting');
  return { cursor };
}
