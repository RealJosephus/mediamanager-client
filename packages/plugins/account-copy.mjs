// @ts-check

import { action, adminGuid } from './media-browser-controls.mjs';
import { username } from './media-browser-accounts.mjs';
import { records } from './metadata-values.mjs';
import { record } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {{id: string, name: string}} Account */
/** @typedef {{id: string, name: string, admin: boolean, disabled: boolean, version: string, tag?: string}} Reviewed */
/** @typedef {{path: string, password: boolean, legacyOptions?(): Promise<string[] | undefined>}} AccountTemplate */
/** @typedef {{copyTargets?: string[], newUsername?: string, copyOptions: string[]}} Selection */
/** @typedef {{page: string, selection: Selection, accounts?: Reviewed[]}} Step */

const prefix = 'user-copy:';
const createPrefix = 'user-template:';
/** @param {string} id */
const normalize = id => id.replace(/-/g, '').toLowerCase();

/** @param {unknown} input @param {string[]} choices @returns {string[]} */
function selection(input, choices) {
  if (!Array.isArray(input) || !input.length || input.length !== new Set(input).size
    || input.some(value => typeof value !== 'string' || !choices.includes(value))) throw new Error('invalid-setting');
  return [...input];
}

/** @param {Translate} tr @param {Request} request @param {string | undefined} currentUser @param {Review} [review]
 * @param {() => Promise<boolean>} [available] @param {AccountTemplate} [template] */
export function accountCopy(tr, request, currentUser, review, available = async () => true, template) {
  /** @type {Step | undefined} */
  let next;
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @param {string} page */
  const owns = page => page.startsWith(prefix) || !!template && page.startsWith(createPrefix);
  /** @param {string} id */
  async function links(id) {
    const result = [];
    if (await available()) result.push({ value: prefix + id, label: tr('Copy account data') });
    if (template) result.push({ value: createPrefix + id, label: tr('Create account from template') });
    return result;
  }

  /** @param {string} path @param {string | undefined} tag @param {object} body */
  async function commit(path, tag, body) {
    try {
      return await request(path, { method: 'POST', timeoutMs: 120000,
        headers: tag ? { 'If-Match': tag } : undefined, body: JSON.stringify(body) });
    } catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 412) throw new Error('configuration-changed');
      throw error;
    }
  }
  /** @param {Account} user @returns {Promise<Reviewed>} */
  async function inspect(user) {
    const path = 'Users/' + user.id;
    const snapshot = await review?.(path);
    const row = record(snapshot ? snapshot.document : await (await request(path)).json());
    const policy = record(row.Policy), settings = record(row.Configuration);
    if (typeof row.Id !== 'string' || normalize(row.Id) !== normalize(user.id) || row.Name !== user.name ||
      typeof policy.IsAdministrator !== 'boolean' || typeof policy.IsDisabled !== 'boolean') throw new Error('configuration-changed');
    if (review && !snapshot?.revisionTag) throw new Error('response');
    return { id: user.id, name: user.name, admin: policy.IsAdministrator, disabled: policy.IsDisabled, tag: snapshot?.revisionTag,
      version: JSON.stringify([row.Name, policy, settings, snapshot?.revisionTag]) };
  }

  /** @param {string} page */
  async function directory(page) {
    const creating = page.startsWith(createPrefix);
    const id = page.slice(creating ? createPrefix.length : prefix.length);
    if (!owns(page) || !adminGuid.test(id) || !creating && !await available()) throw new Error('forbidden');
    const legacy = creating && await template?.legacyOptions?.();
    const data = legacy ? { DataOptions: legacy.map(Id => ({ Id })) }
      : record(await (await request('Users/CopyDataOptions')).json());
    const supported = new Map([
      ['userpolicy', tr('Permissions and parental controls')],
      ['userconfiguration', tr('Account settings and preferences')],
      ['userdata', tr('Favorites and playback history')],
    ]);
    const kinds = records(data.DataOptions).filter(row => supported.has(row.Id))
      .map(row => ({ value: String(row.Id), label: supported.get(row.Id) ?? '' }));
    if (!kinds.length || kinds.length !== new Set(kinds.map(kind => kind.value)).size) throw new Error('response');
    const rows = records(await (await request('Users')).json());
    const seen = new Set();
    /** @type {Account[]} */
    const users = [];
    for (const row of rows) {
      if (typeof row.Id !== 'string' || !adminGuid.test(row.Id) || seen.has(normalize(row.Id)) ||
        typeof row.Name !== 'string' || !row.Name.trim()) throw new Error('response');
      seen.add(normalize(row.Id));
      users.push({ id: row.Id, name: row.Name });
    }
    const source = users.find(user => normalize(user.id) === normalize(id));
    if (!source) throw new Error('configuration-changed');
    if (currentUser) {
      const current = users.find(user => normalize(user.id) === normalize(currentUser));
      if (!current) throw new Error('forbidden');
      const caller = await inspect(current);
      if (!caller.admin || caller.disabled) throw new Error('forbidden');
    }
    return { source, targets: users.filter(user => user !== source), kinds, creating };
  }

  /** @param {string} page */
  async function open(page) {
    const step = next?.page === page ? next : undefined;
    next = undefined;
    const { source, targets, kinds, creating } = await directory(page);
    const title = tr('Copy from {name}', { name: source.name });
    /** @type {Field[]} */
    const fields = [];
    /** @type {Selection} */
    const values = step?.selection ?? (creating ? { copyOptions: [], newUsername: '' } : { copyOptions: [], copyTargets: [] });
    const accounts = step?.accounts;
    if (accounts) {
      const selected = values.copyOptions.map(id => kinds.find(choice => choice.value === id)?.label);
      if (selected.some(label => !label) || accounts[0]?.name !== source.name ||
        accounts.slice(1).some(row => !targets.some(target => target.id === row.id && target.name === row.name))) {
        throw new Error('configuration-changed');
      }
      fields.push({ id: 'copyCategories', kind: 'status-card', label: tr('Data to copy'), description: selected.join('\n') });
      if (creating) {
        fields.push({ id: 'newAccount', kind: 'status-card', label: tr('New username'), description: values.newUsername });
        if (template?.password) fields.push({ id: 'initialPassword', kind: 'secret', label: tr('Initial password (optional)') });
      } else {
        fields.push({ id: 'recipients', kind: 'status-card', label: tr('Destination accounts'),
          description: accounts.slice(1).map(row => row.name).join('\n') });
      }
      if (!creating && values.copyOptions.includes('userpolicy')) {
        const warning = accounts[0].admin ? tr('This grants administrator access to all destination accounts.')
          : tr('This removes administrator access from all destination accounts.');
        fields.push({ id: 'copyPrivileges', kind: 'status-card', label: warning, description: accounts[0].disabled
          ? tr('Destination accounts will be disabled.') : tr('Destination accounts will be enabled.') });
      }
      fields.push(action('editCopy', tr('Edit selection'), tr('Edit selection')));
      if (creating) {
        fields.push(action('createFromTemplate', tr('Create account'), template?.password
          ? tr('Create this account? A blank password permits sign-in without a password.')
          : tr('Create a passwordless account? Set a password on the account page after creation.')));
      } else {
        fields.push(action('copyData', tr('Copy account data'), tr('Copy from {name} to {targets}? Matching data will be overwritten.',
          { name: source.name, targets: tr.list(accounts.slice(1).map(row => row.name)) })));
      }
    } else if (creating || targets.length) {
      if (creating) fields.push({ id: 'newUsername', kind: 'text', label: tr('New username'), required: true });
      else fields.push({ id: 'copyTargets', kind: 'multiselect', label: tr('Destination accounts'), required: true,
        options: targets.map(user => ({ value: user.id, label: user.name })) });
      fields.push({ id: 'copyOptions', kind: 'multiselect', label: tr('Data to copy'), required: true, options: kinds },
        action('reviewCopy', tr('Review account copy'), tr('Review account copy')));
    } else fields.push({ id: 'noRecipients', kind: 'status-card', label: tr('No other accounts are available.') });
    return { page, source, targets, kinds, title, fields, accounts, values, creating, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    const editable = !view.accounts && (view.creating || view.targets.length > 0);
    const keys = editable ? Object.fromEntries(Object.keys(view.values).map(key => [key, page + ':' + key])) : {};
    return { schema: { version: 1, sections: [{ id: 'copy', title: view.title, fields: view.fields }] }, baselineSnapshot,
      values: editable ? view.values : view.creating && template?.password ? { initialPassword: '' } : {}, actionDraftKeys: keys };
  }

  /** @param {string} name @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(name, values, baseline) {
    const view = revisions.get(baseline);
    if (!view || view.page !== baseline.page || view.used) throw new Error('configuration-changed');
    if (!view.fields.some(field => field.kind === 'danger-action' && field.id === name)) throw new Error('forbidden');
    const { page, source, accounts, creating } = view;
    const { source: fresh, targets, kinds } = await directory(page);
    if (source.name !== fresh.name) throw new Error('configuration-changed');
    const consume = () => {
      if (view.used) throw new Error('configuration-changed');
      view.used = true;
    };
    if (!accounts) {
      if (Object.keys(values).length !== 2) throw new Error('invalid-setting');
      const copyOptions = selection(values.copyOptions, view.kinds.map(row => row.value));
      if (copyOptions.some(id => !kinds.some(option => option.value === id))) throw new Error('configuration-changed');
      const recipients = [await inspect(source)];
      const selected = creating ? { newUsername: username(values.newUsername) }
        : { copyTargets: selection(values.copyTargets, view.targets.map(row => row.id)) };
      if (creating && [source, ...targets].some(user => user.name.toLowerCase() === selected.newUsername?.toLowerCase())) {
        throw new Error('invalid-setting');
      }
      for (const id of selected.copyTargets ?? []) {
        const row = view.targets.find(user => user.id === id);
        if (!row || !targets.some(user => user.id === row.id && user.name === row.name)) throw new Error('configuration-changed');
        recipients.push(await inspect(row));
      }
      consume();
      next = { page, selection: { ...selected, copyOptions }, accounts: recipients };
      return { outcome: 'completed', message: tr('Review account copy') };
    }
    if (Object.keys(values).some(key => !creating || !template?.password || key !== 'initialPassword' ||
      typeof values.initialPassword !== 'string')) throw new Error('invalid-setting');
    if (name === 'editCopy') {
      consume();
      next = { page, selection: view.values };
      return { outcome: 'completed', message: tr('Edit selection') };
    }
    for (const account of accounts) {
      if ((await inspect(account)).version !== account.version) throw new Error('configuration-changed');
    }
    const { copyTargets, copyOptions } = view.values;
    if (copyOptions.some(id => !kinds.some(option => option.value === id))) throw new Error('configuration-changed');
    if (creating) {
      if (!template || !accounts[0]) throw new Error('forbidden');
      const Name = username(view.values.newUsername);
      if ([fresh, ...targets].some(user => user.name.toLowerCase() === Name.toLowerCase())) throw new Error('configuration-changed');
      const Password = template.password && values.initialPassword;
      consume();
      const response = await commit(template.path, accounts[0].tag,
        { Name, CopyFromUserId: source.id, UserCopyOptions: copyOptions, ...(Password ? { Password } : {}) });
      const created = record(await response.json());
      if (typeof created.Id !== 'string' || !adminGuid.test(created.Id) || created.Name !== Name ||
        [source, ...targets].some(user => normalize(user.id) === normalize(created.Id))) throw new Error('response');
      const saved = record(await (await request('Users/' + created.Id)).json());
      if (saved.Id !== created.Id || saved.Name !== Name) throw new Error('configuration-changed');
      if (Password && saved.HasPassword !== true) return { outcome: 'blocked', refresh: true,
        message: tr('The server created the account without the requested password. Set a password on the account page.') };
      return { outcome: 'completed', message: tr('Account created.') };
    }
    consume();
    await commit('Users/' + source.id + '/CopyData', review ? accounts.map(row => row.tag).join(', ') : undefined,
      { ToUserIds: copyTargets, CopyOptions: copyOptions });
    return { outcome: 'completed', message: tr('Account data copied.') };
  }

  return { owns, links, load, act, reset() { next = undefined; } };
}
