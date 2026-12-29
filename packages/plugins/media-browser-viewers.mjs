// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';
import { accountChoices } from './media-browser-user-choice.mjs';
import { playbackIdentity } from './device-playback.mjs';
import { sameSetting } from './media-browser-configuration.mjs';

/** @typedef {import('./media-browser-clients.mjs').Session} Session */
/** @typedef {import('./media-browser-admin.mjs').AdminState} State */
/** @typedef {{id: string, name: string}} Account */
/** @typedef {{id: string, device: string, owner: string, local: boolean, name: string, screen?: string, client?: string}} Target */
/** @typedef {{owner: Target, viewer?: Account}} Link */
/** @typedef {{server: string, review?: import('./media-browser-admin.mjs').ReviewConfiguration}} ViewerOptions */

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

/** @param {Session} row */
function description(row) {
  return { id: row.Id, device: row.DeviceId, name: row.DeviceName, client: row.Client, owner: key(row.UserId),
    username: row.UserName, viewers: members(row), item: row.NowPlayingItem?.Id, title: row.NowPlayingItem?.Name };
}

// Only participating sources opt in. Listing sessions never fetches the
// account directory. A specific viewer page owns the pair being reviewed.
/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {() => Promise<{rows: Session[], permitted: Set<string>}>} sessions
 * @param {ViewerOptions | undefined} options @param {string} [operator] @param {string} [device] */
export function sessionViewers(tr, request, sessions, options, operator, device) {
  let serial = 0;
  /** @type {Map<string, Link>} */
  const links = new Map();
  /** @param {Session} row @param {Set<string>} permitted @returns {Target | undefined} */
  function target(row, permitted) {
    const owner = key(row.UserId);
    if (!options?.server || row.ServerId !== options.server || !owner || !row.UserName || !row.DeviceId
      || row.IsActive === false || !Array.isArray(row.AdditionalUsers) || !/^[a-zA-Z0-9_-]{1,256}$/.test(row.Id)) return;
    const local = owner === key(operator) && device === row.DeviceId;
    if (local || permitted.has(row.Id)) return { id: row.Id, device: row.DeviceId, owner, local,
      name: row.UserName, screen: row.DeviceName, client: row.Client };
  }
  /** @param {Session} row @param {Target} owner */
  function label(row, owner) {
    return [owner.local && tr('This device'), row.DeviceName || row.Client, row.UserName].filter(Boolean).join(' · ');
  }
  /** @param {Link} link @param {string} label */
  function linkTo(link, label) {
    const value = 'viewers:' + ++serial;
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
    const users = await (await request('Users', { cache: 'no-store' })).json();
    const accounts = accountChoices(users);
    /** @type {Set<string>} */
    const enabled = new Set();
    for (const user of users) {
      const id = key(user.Id);
      if (!id || user.ServerId !== options.server) throw Error('configuration-changed');
      if (user.Policy?.IsDisabled === false) enabled.add(id);
      if (operator && key(operator) === id && user.Policy?.IsAdministrator !== true) throw Error('forbidden');
    }
    if (operator && !enabled.has(key(operator))) throw Error('forbidden');
    const { rows, permitted } = await sessions();
    const matches = rows.filter(row => row.Id === owner.id);
    const [row] = matches;
    if (matches.length !== 1 || !row || !sameSetting(target(row, permitted), owner) || !enabled.has(owner.owner)
      || accounts.get(owner.owner)?.name !== row.UserName || links.get(page) !== link) throw Error('configuration-changed');
    const current = description(row);
    const selected = viewer && accounts.get(viewer.id);
    if (viewer && (!selected || viewer.name !== selected.name || viewer.id === owner.owner)) throw Error('configuration-changed');
    const joined = viewer && current.viewers.some(member => member.id === viewer.id);
    if (viewer && !joined && !enabled.has(viewer.id)) throw Error('configuration-changed');
    if (review) {
      const pair = /** @type {{Session?: Session, User?: {Id: string, Name: string}}} */ (review.document);
      if (!pair?.Session || !sameSetting(description(pair.Session), current) || !viewer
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
        const title = tr('Watch together') + ' · ' + label(row, owner);
        const cached = prior.get(owner.id);
        if (!cached || !sameSetting(cached.link.owner, owner)) return [linkTo({ owner }, title)];
        links.set(cached.value, cached.link);
        return [{ value: cached.value, label: title }];
      });
    },
    /** @param {string} page @returns {Promise<State>} */
    async load(page) {
      const { owner, viewer, row, accounts, enabled, joined, review, current, playback } = await read(page);
      const title = label(row, owner);
      const names = current.viewers.map(member => accounts.get(member.id)?.name ?? member.name);
      const values = { primary: [title, current.title].filter(Boolean).join('\n'), viewers: names.length ? tr.list(names) : tr('None') };
      /** @type {import('./media-browser-admin.mjs').AdminField[]} */
      const fields = [{ id: 'primary', kind: 'status-card', label: tr('Primary viewer') },
        { id: 'viewers', kind: 'status-card', label: tr('Additional viewers') }];
      const schema = { version: /** @type {const} */ (1), sections: [{ id: 'audience', title, fields }] };
      if (!viewer) {
        for (const [id, link] of links) if (link.viewer) links.delete(id);
        const pages = Array.from(accounts, ([id, user]) => {
          const present = current.viewers.some(member => member.id === id);
          if (id === owner.owner || !present && !enabled.has(id)) return [];
          return [linkTo({ owner, viewer: { id, name: user.name } }, tr(present ? 'Remove viewer' : 'Add viewer') + ' · ' + user.name)];
        }).flat();
        return { schema, values, pages, baselineSnapshot: { page } };
      }
      fields.push(action(joined ? 'removeViewer' : 'addViewer', tr(joined ? 'Remove viewer' : 'Add viewer') + ' · ' + viewer.name,
        tr(joined ? 'Stop sharing playback and watched status on {device} with {name}? Existing history will be kept.'
          : 'Share playback and watched status on {device} with {name} until removed or the session ends?',
        { device: title, name: viewer.name })));
      return { schema, values, baselineSnapshot: { page, current, playback, tag: review?.revisionTag } };
    },
    /** @param {string} command @param {State['values']} inputs @param {State['baselineSnapshot']} baseline
     * @param {() => void} consume @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
    async act(command, inputs, baseline, consume) {
      const { page } = baseline;
      if (typeof page !== 'string' || Object.keys(inputs).length) throw Error('forbidden');
      const { joined, viewer, current, playback, path, review } = await read(page);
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
        const after = await read(page);
        if (!sameSetting(after.current, { ...current, viewers: expected })) throw Error('configuration-unverified');
      } catch { throw Error('configuration-unverified'); }
      return { outcome: 'completed', returnToParent: true, message: tr(joined ? 'Viewer removed.' : 'Viewer added.') };
    },
  };
}
