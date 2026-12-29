// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';
import { accountChoices } from './media-browser-user-choice.mjs';
import { controllableSessions, playbackIdentity } from './device-playback.mjs';
import { sameSetting } from './media-browser-configuration.mjs';

/** @typedef {import('./media-browser-clients.mjs').Session} Session */
/** @typedef {import('./media-browser-admin.mjs').AdminState} State */
/** @typedef {{id: string, name: string}} Account */
/** @typedef {{id: string, device: string, owner: string, local: boolean, name: string, screen?: string, client?: string}} Target */
/** @typedef {{owner: Target, viewer?: Account}} Link */
/** @typedef {{server: string, review?: import('./media-browser-admin.mjs').ReviewConfiguration}} ViewerOptions */
/** @typedef {{account: Account, scope: number, read(): Promise<import('./media-browser-accounts.mjs').User>}} Personal */
/** @typedef {ReturnType<typeof import('./localize.mjs').localize> & Partial<Pick<import('./media-browser-admin.mjs').Translate, 'list'>>} Translate */

/** @param {unknown} id */
function key(id) {
  if (typeof id !== 'string' || !adminGuid.test(id)) return '';
  const value = id.replace(/-/g, '').toLowerCase();
  return /^0+$/.test(value) ? '' : value;
}

/** @param {Session} row */
function members(row) {
  if (!Array.isArray(row.AdditionalUsers)) throw Error('configuration-changed');
  const seen = new Set([key(row.UserId)]);
  return row.AdditionalUsers.map(user => {
    const id = key(user?.UserId);
    if (!id || seen.has(id) || typeof user.UserName !== 'string' || !user.UserName.trim()) throw Error('configuration-changed');
    seen.add(id);
    return { id, name: user.UserName };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** @param {Session} row @param {Personal} [personal] */
function description(row, personal) {
  return { id: row.Id, device: row.DeviceId, name: row.DeviceName, client: row.Client, owner: key(row.UserId),
    username: row.UserName, viewers: members(row).filter(user => !personal || user.id === personal.account.id),
    item: row.NowPlayingItem?.Id, title: row.NowPlayingItem?.Name };
}

/** @param {Translate} tr @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {ViewerOptions} options @param {string} device @param {Personal} personal */
export function personalViewing(tr, request, options, device, personal) {
  const { id } = personal.account;
  async function sessions() {
    const rows = await controllableSessions(request, id);
    return { rows, permitted: new Set(rows.map(row => row.Id)) };
  }
  const viewers = sessionViewers(tr, request, sessions, options, id, device, personal);
  return {
    ...viewers,
    /** @returns {Promise<State>} */
    async directory() {
      const { rows, permitted } = await sessions();
      const pages = viewers.links(rows, permitted);
      const title = tr('Watch together');
      return { pages, schema: { version: 1, sections: [{ id: 'sessions', title, fields: [
        { id: 'account', kind: 'status-card', label: personal.account.name },
      ] }] }, values: { account: tr(pages.length ? 'Choose a device to share playback history.' : 'No other devices are available.') },
        baselineSnapshot: {} };
    },
  };
}

// Only participating sources opt in. Listing sessions never fetches the
// account directory. A specific viewer page owns the pair being reviewed.
/** @param {Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {() => Promise<{rows: Session[], permitted: Set<string>}>} sessions
 * @param {ViewerOptions | undefined} options @param {string} [operator] @param {string} [device] @param {Personal} [personal] */
export function sessionViewers(tr, request, sessions, options, operator, device, personal) {
  let serial = 0;
  /** @type {Map<string, Link>} */
  const links = new Map();
  /** @param {Session} row @param {Set<string>} permitted @returns {Target | undefined} */
  function target(row, permitted) {
    const owner = key(row.UserId);
    if (!options?.server || row.ServerId !== options.server || !owner || !row.UserName || !row.DeviceId
      || row.IsActive === false || !Array.isArray(row.AdditionalUsers) || !/^[a-zA-Z0-9_-]{1,256}$/.test(row.Id)) return;
    if (personal && (!device || owner === personal.account.id || device === row.DeviceId || row.SupportsRemoteControl !== true)) return;
    const local = owner === key(operator) && device === row.DeviceId;
    if (local || permitted.has(row.Id)) return { id: row.Id, device: row.DeviceId, owner, local,
      name: row.UserName, screen: row.DeviceName, client: row.Client };
  }
  /** @param {Session} row @param {Target} owner @param {Translate} [translate] */
  function label(row, owner, translate = tr) {
    return [owner.local && translate('This device'), row.DeviceName || row.Client, row.UserName].filter(Boolean).join(' · ');
  }
  /** @param {Link} link @param {string} label */
  function linkTo(link, label) {
    const value = (personal ? 'watch-together:' + personal.scope + ':' : 'viewers:') + ++serial;
    links.set(value, link);
    return { value, label };
  }
  /** @param {string} page */
  async function read(page) {
    const link = links.get(page);
    if (!link || !options?.server) throw Error('configuration-changed');
    const { owner, viewer } = link;
    const path = viewer && 'Sessions/' + owner.id + '/User/' + viewer.id;
    const review = path && options.review ? await options.review(path) : undefined;
    const users = personal ? [await personal.read()] : await (await request('Users', { cache: 'no-store' })).json();
    const accounts = accountChoices(users);
    /** @type {Set<string>} */
    const enabled = new Set();
    for (const user of users) {
      const id = key(user.Id);
      if (!id || user.ServerId !== options.server) throw Error('configuration-changed');
      if (user.Policy?.IsDisabled === false || personal && id === personal.account.id && user.Policy?.IsDisabled !== true) enabled.add(id);
      if (!personal && operator && key(operator) === id && user.Policy?.IsAdministrator !== true) throw Error('forbidden');
    }
    if (operator && !enabled.has(key(operator))) throw Error('forbidden');
    const { rows, permitted } = await sessions();
    const matches = rows.filter(row => row.Id === owner.id);
    const [row] = matches;
    if (matches.length !== 1 || !row || !sameSetting(target(row, permitted), owner) || links.get(page) !== link ||
      (!personal && (!enabled.has(owner.owner) || accounts.get(owner.owner)?.name !== row.UserName))) throw Error('configuration-changed');
    const current = description(row, personal);
    const selected = viewer && accounts.get(viewer.id);
    if (viewer && (!selected || viewer.name !== selected.name || viewer.id === owner.owner)) throw Error('configuration-changed');
    const joined = viewer && current.viewers.some(member => member.id === viewer.id);
    if (viewer && !joined && !enabled.has(viewer.id)) throw Error('configuration-changed');
    if (review) {
      const pair = /** @type {{Session?: Session, User?: {Id: string, Name: string}}} */ (review.document);
      if (!pair?.Session || !sameSetting(description(pair.Session, personal), current) || !viewer
        || key(pair.User?.Id) !== viewer.id || pair.User?.Name !== viewer.name) throw Error('configuration-changed');
    }
    return { owner, viewer, row, accounts, enabled, joined, path, review, current, playback: playbackIdentity(row) };
  }
  return {
    /** @param {Session[]} rows @param {Set<string>} permitted */
    links(rows, permitted) {
      // Session feeds reorder on playback updates. Preserve navigation and
      // focus for an unchanged destination, never a pending viewer action.
      const prior = new Map([...links].flatMap(([value, link]) =>
        link.viewer ? [] : [[link.owner.id, { value, link }]]));
      links.clear();
      const seen = new Set(), duplicate = new Set();
      for (const row of rows) {
        if (seen.has(row.Id)) duplicate.add(row.Id);
        seen.add(row.Id);
      }
      return rows.flatMap(row => {
        const owner = target(row, permitted);
        if (!owner || duplicate.has(row.Id)) return [];
        if (personal) {
          const joined = members(row).some(member => member.id === personal.account.id);
          return [linkTo({ owner, viewer: personal.account },
            [label(row, owner), joined && tr('Sharing playback history')].filter(Boolean).join(' · '))];
        }
        const title = tr('Watch together') + ' · ' + label(row, owner);
        const cached = prior.get(owner.id);
        if (!cached || !sameSetting(cached.link.owner, owner)) return [linkTo({ owner }, title)];
        links.set(cached.value, cached.link);
        return [{ value: cached.value, label: title }];
      });
    },
    /** @param {string} page @param {Translate} [translate] @returns {Promise<State>} */
    async load(page, translate = tr) {
      const { owner, viewer, row, accounts, enabled, joined, review, current, playback } = await read(page);
      const title = label(row, owner, translate);
      const names = current.viewers.map(member => accounts.get(member.id)?.name ?? member.name);
      const values = { primary: [title, current.title].filter(Boolean).join('\n'),
        ...(!personal && { viewers: names.length ? translate.list?.(names) ?? names.join(', ') : translate('None') }) };
      /** @type {import('./media-browser-admin.mjs').AdminField[]} */
      const fields = [{ id: 'primary', kind: 'status-card', label: translate('Primary viewer') }];
      if (!personal) fields.push({ id: 'viewers', kind: 'status-card', label: translate('Additional viewers') });
      const schema = { version: /** @type {const} */ (1), sections: [{ id: 'audience', title, fields }] };
      if (!viewer) {
        for (const [id, link] of links) if (link.viewer) links.delete(id);
        const pages = Array.from(accounts, ([id, user]) => {
          const present = current.viewers.some(member => member.id === id);
          if (id === owner.owner || !present && !enabled.has(id)) return [];
          return [linkTo({ owner, viewer: { id, name: user.name } }, translate(present ? 'Remove viewer' : 'Add viewer') + ' · ' + user.name)];
        }).flat();
        return { schema, values, pages, baselineSnapshot: { page } };
      }
      const button = personal ? translate(joined ? 'Leave this session' : 'Join this session') : translate(joined ? 'Remove viewer' : 'Add viewer');
      fields.push(action(joined ? 'removeViewer' : 'addViewer', button + ' · ' + viewer.name,
        translate(joined ? 'Stop sharing playback and watched status on {device} with {name}? Existing history will be kept.'
          : 'Share playback and watched status on {device} with {name} until removed or the session ends?',
        { device: title, name: viewer.name })));
      return { schema, values, baselineSnapshot: { page, current, playback, tag: review?.revisionTag } };
    },
    /** @param {string} command @param {State['values']} inputs @param {State['baselineSnapshot']} baseline
     * @param {() => void} consume @param {Translate} [translate] @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
    async act(command, inputs, baseline, consume, translate = tr) {
      const { page } = baseline;
      if (typeof page !== 'string' || Object.keys(inputs).length) throw Error('forbidden');
      const { joined, owner, viewer, current, playback, path, review } = await read(page);
      if (!path || !viewer || command !== (joined ? 'removeViewer' : 'addViewer')
        || !sameSetting(current, baseline.current) || !sameSetting(playback, baseline.playback)
        || review?.revisionTag !== baseline.tag) throw Error('configuration-changed');
      consume();
      const expected = joined ? current.viewers.filter(member => member.id !== viewer.id)
        : [...current.viewers, viewer].sort((a, b) => a.id.localeCompare(b.id));
      try {
        await (review?.write ?? request)(path, { method: joined ? 'DELETE' : 'POST' });
      } catch (error) {
        if (error instanceof Error && ['configuration-changed', 'forbidden', 'unauthorized'].includes(error.message)) throw error;
        throw Error('configuration-unverified');
      }
      try {
        if (personal && joined) {
          // Membership may have been the last control grant. The caller's
          // own session directory still includes every session they belong to.
          await personal.read();
          const rows = await (await request('Sessions?' + new URLSearchParams({ deviceId: owner.device }), { cache: 'no-store' })).json();
          if (!Array.isArray(rows) || rows.some(row => !row?.Id || row.DeviceId !== owner.device ||
            row.ServerId !== options?.server || row.Id === owner.id && members(row).some(member => member.id === viewer.id))) {
            throw Error('configuration-unverified');
          }
        } else {
          const after = await read(page);
          if (!sameSetting(after.current, { ...current, viewers: expected })) throw Error('configuration-unverified');
        }
      } catch { throw Error('configuration-unverified'); }
      return { outcome: 'completed', returnToParent: true, message: translate(joined ? 'Viewer removed.' : 'Viewer added.') };
    },
  };
}
