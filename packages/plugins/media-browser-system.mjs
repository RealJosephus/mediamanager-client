// @ts-check
import { action } from './media-browser-controls.mjs';
import { privateLogText } from './media-browser-logs.mjs';
import { accountChoices } from './media-browser-user-choice.mjs';
import { activityFilters, activityLevels } from './activity-filters.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */

const activityLimit = 50;
const countLabels = new Map([
  ['ItemCount', 'Total items'], ['MovieCount', 'Movies'], ['SeriesCount', 'Series'], ['EpisodeCount', 'Episodes'],
  ['ArtistCount', 'Artists'], ['AlbumCount', 'Albums'], ['SongCount', 'Songs'], ['MusicVideoCount', 'Music videos'],
  ['BoxSetCount', 'Collections'], ['BookCount', 'Books'], ['AudioBookCount', 'Audiobooks'],
  ['ProgramCount', 'TV programs'], ['TrailerCount', 'Trailers'],
  ['GameCount', 'Games'], ['GameSystemCount', 'Game systems'],
]);
const driveLabels = new Map([
  ['Fixed', 'Fixed drive'], ['Network', 'Network drive'], ['Ram', 'RAM disk'], ['CDRom', 'Optical drive'],
  ['Removable', 'Removable drive'], ['NoRootDirectory', 'No root directory'], ['Unknown', 'Unknown'],
]);
const paths = new Map([
  ['ProgramData', 'Program data'], ['Cache', 'Cache'], ['ImageCache', 'Image cache'],
  ['InternalMetadata', 'Internal metadata'], ['TranscodingTemp', 'Transcoding'],
  ['Log', 'Logs'], ['Web', 'Web application'],
]);

/** @param {unknown[]} parts */
function line(parts) {
  return parts.filter(value => typeof value === 'string' && value.trim()).join(' · ');
}

/** @param {import('./media-browser-admin.mjs').Translate} tr @param {number} count */
function bytes(tr, count) {
  if (!Number.isFinite(count) || count < 0) return '—';
  const unit = Math.min(5, Math.floor(Math.log2(Math.max(count, 1)) / 10));
  return tr.number(count / 1024 ** unit, { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][unit];
}

/** @param {string} page */
export function systemPage(page) {
  return page === 'system' || page === 'migration-inventory' || page === 'activity' || /^activity:[1-9]\d{0,9}$/.test(page)
    || page === 'counts' || /^counts:[a-f0-9]{32}$/.test(page);
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ storageInfo?: boolean, categoryCountsOnly?: boolean, activityMode?: import('./activity-filters.mjs').ActivityMode
 *   | ((version: unknown) => import('./activity-filters.mjs').ActivityMode) }} [options] */
export function systemAdmin(tr, request, { storageInfo = true, categoryCountsOnly = false, activityMode = 'since' } = {}) {
  async function info() {
    const data = await (await request('System/Info')).json();
    if (typeof data?.Id !== 'string' || !data.Id || typeof data.ServerName !== 'string') throw Error('response');
    return data;
  }

  /** @param {number} start @param {number} limit @param {URLSearchParams} [filters] */
  async function events(start, limit, filters) {
    const query = new URLSearchParams({ StartIndex: String(start), Limit: String(limit) });
    filters?.forEach((value, key) => query.append(key, value));
    const data = await (await request('System/ActivityLog/Entries?' + query)).json();
    if (!Array.isArray(data?.Items) || !Number.isSafeInteger(data.TotalRecordCount) || data.TotalRecordCount < 0) throw Error('response');
    return data;
  }

  /** @param {string} page @param {State['values']} [input] @returns {Promise<State>} */
  async function activity(page, input) {
    const offset = page === 'activity' ? 0 : Number(page.slice(9));
    if (offset > 2147483647 || !Number.isSafeInteger(offset)) throw Error('forbidden');
    const mode = typeof activityMode === 'function' ? activityMode((await info()).Version) : activityMode;
    const filters = activityFilters(tr, mode, input);
    const { Items, TotalRecordCount } = await events(offset, activityLimit, filters.params);
    /** @type {Field[]} */
    const fields = [];
    /** @type {Record<string, unknown>} */
    const values = {};
    for (const [i, event] of Items.entries()) {
      if (!event || typeof event.Name !== 'string') throw Error('response');
      const id = 'event:' + i;
      const severity = activityLevels.includes(event.Severity) ? tr(event.Severity) : event.Severity;
      fields.push({ id, label: privateLogText(line([tr.timestamp(event.Date), severity, event.Type])) || tr('Activity'), kind: 'status-card' });
      values[id] = privateLogText([...new Set([event.Name, event.ShortOverview, event.Overview].filter(item => typeof item === 'string' && item))].join('\n'));
    }
    if (!fields.length) {
      fields.push({ id: 'empty', label: tr('Activity'), kind: 'status-card', statusKey: 'server:noEntries' });
      values.empty = 'No entries available.';
    }
    const next = offset + Items.length;
    const title = tr('Activity') + ' · ' + (Items.length ? tr.number(offset + 1) + '–' + tr.number(next) + ' / ' : '') + tr.number(TotalRecordCount);
    const sections = [{ id: 'activity', title, fields }];
    if (!offset) {
      sections.push({ id: filters.query.section, title: tr('Filter activity'), fields: filters.fields });
      Object.assign(values, filters.values);
    }
    return { schema: { version: 1, sections }, ...(!offset && { query: filters.query }),
      pages: Items.length && next < TotalRecordCount && next <= 2147483647
        ? [{ value: 'activity:' + next, label: tr(filters.params.has('SortBy') ? 'Next page' : 'Older activity'), carryQuery: true }] : [],
      values, baselineSnapshot: { page } };
  }

  /** @param {string} page @returns {Promise<State>} */
  async function statistics(page) {
    // Resolve the account on every read so a removed user never falls back
    // to the current session or an unscoped API key.
    const accounts = accountChoices(await (await request('Users')).json());
    const account = page === 'counts' ? undefined : accounts.get(page.slice(7));
    if (!account && page !== 'counts') throw Error('forbidden');
    /** @param {boolean} favorites @returns {Promise<{ section: Section, values: Record<string, string> }>} */
    async function read(favorites) {
      const query = new URLSearchParams();
      if (account) query.set('UserId', account.id);
      if (favorites) query.set('IsFavorite', 'true');
      const data = await (await request('Items/Counts' + (account ? '?' + query : ''))).json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('response');
      const id = favorites ? 'favorites' : 'counts';
      /** @type {Field[]} */
      const fields = [];
      /** @type {Record<string, string>} */
      const values = {};
      for (const [key, label] of countLabels) {
        if (!Object.hasOwn(data, key) || key === 'ItemCount' && categoryCountsOnly) continue;
        const count = data[key];
        if (!Number.isSafeInteger(count) || count < 0) throw Error('response');
        const field = id + ':' + key;
        fields.push({ id: field, kind: 'status-card', label: tr(label) });
        values[field] = tr.number(count);
      }
      if (!fields.length) throw Error('response');
      const title = line([account?.name, favorites ? tr('Favorites') : tr('Library statistics')]);
      return { section: { id, title, fields }, values };
    }
    const groups = await Promise.all(account && !categoryCountsOnly ? [read(false), read(true)] : [read(false)]);
    const pages = account ? undefined : Array.from(accounts, ([key, entry]) => ({ value: 'counts:' + key, label: entry.name }));
    return { schema: { version: 1, sections: groups.map(group => group.section) },
      values: Object.assign({}, ...groups.map(group => group.values)), pages, editableFields: [], baselineSnapshot: { page } };
  }

  async function storage() {
    if (!storageInfo) return;
    try {
      const row = await (await request('System/Info/Storage')).json();
      if (!Array.isArray(row?.Libraries)) throw Error('response');
      return row;
    } catch (error) {
      if (error instanceof Error && 'status' in error && [404, 405, 501].includes(Number(error.status))) return;
      throw error;
    }
  }

  /** @param {string} page @param {State['values']} [query] @returns {Promise<State>} */
  async function load(page, query) {
    if (!systemPage(page)) throw Error('forbidden');
    if (page === 'migration-inventory') {
      // Check an administrator-only resource before reading the other lists.
      // Do not retain activity entries, accounts, remote URLs or policy objects.
      await events(0, 1);
      const server = await info();
      const [users, libraries, capacity] = await Promise.all([request('Users').then(r => r.json()),
        request('Library/VirtualFolders').then(r => r.json()), storage()]);
      if (!Array.isArray(users) || !Array.isArray(libraries)) throw Error('response');
      const current = await info();
      if (current.Id !== server.Id || current.Version !== server.Version) throw Error('configuration-changed');
      /** @param {unknown} value */
      const physical = value => typeof value === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(value)
        && !/[?@#\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|:\/\//u.test(value)
        && value.length < 2048 && privateLogText(value) === value ? value : tr('Verify on host');
      /** @param {string} flag */
      const count = flag => users.every(user => typeof user?.Policy?.[flag] === 'boolean')
        ? users.filter(user => user.Policy[flag]).length : tr('Unknown');
      /** @type {Record<string, string>} */
      const values = {
        overview: [tr('This is a live inventory. Stop the service and verify these paths on the host before converting files.'),
          tr('Check what the uninstaller deletes. Keep data and configuration on persistent storage before removing a container.')].join('\n'),
        accounts: [tr('User accounts') + ' · ' + users.length, tr('Administrators') + ' · ' + count('IsAdministrator'),
          tr('Disabled') + ' · ' + count('IsDisabled')].join('\n'),
        folders: tr('Media libraries') + ' · ' + libraries.length,
      };
      /** @type {Field[]} */
      const fields = [
        { id: 'overview', kind: 'status-card', label: tr('Migration inventory') },
        { id: 'accounts', kind: 'status-card', label: tr('User accounts') },
        { id: 'folders', kind: 'status-card', label: tr('Media libraries') },
      ];
      // Only join storage reports to locations already selected for the
      // inventory. Device IDs can be URLs or private mount names. Use them
      // only to group observations, never as labels or snapshot fields.
      /** @type {Map<string, Set<string>>} */
      const reviewed = new Map();
      /** @param {unknown} path @param {string} label */
      function record(path, label) {
        const approved = physical(path);
        if (typeof path === 'string' && approved === path) {
          const names = reviewed.get(path) ?? new Set();
          names.add(label);
          reviewed.set(path, names);
        }
        return approved;
      }
      for (const [key, title] of paths) {
        if (!server[key + 'Path']) continue;
        fields.push({ id: key, kind: 'status-card', label: tr(title) });
        values[key] = record(server[key + 'Path'], tr(title));
      }
      for (const [index, library] of libraries.entries()) {
        const id = 'library.' + index;
        const label = tr('Media library') + ' ' + (index + 1);
        /** @type {unknown[]} */
        const locations = Array.isArray(library?.Locations) ? library.Locations : [];
        fields.push({ id, kind: 'status-card', label });
        values[id] = [...new Set(locations.map(path =>
          record(path, locations.length > 1 ? label + ' · ' + physical(path) : label)))].join('\n') || tr('Verify on host');
      }
      /** @type {Map<string, {drive:string,space:string,names:Set<string>}>} */
      const devices = new Map();
      const reports = [...paths.keys()].map(key => capacity?.[key + 'Folder']);
      for (const library of capacity?.Libraries ?? []) {
        if (!Array.isArray(library?.Folders)) throw Error('response');
        for (const folder of library.Folders) reports.push(folder);
      }
      for (const row of reports) {
        const names = reviewed.get(row?.Path);
        if (!names || typeof row.DeviceId !== 'string' || !row.DeviceId.trim()) continue;
        const drive = tr(driveLabels.get(row.StorageType) ?? 'Unknown');
        const space = [row.FreeSpace, row.UsedSpace].every(value => Number.isSafeInteger(value) && value >= 0)
          ? tr('Free {free} · Used {used}', { free: bytes(tr, row.FreeSpace), used: bytes(tr, row.UsedSpace) }) : tr('Verify on host');
        const group = devices.get(row.DeviceId) ?? { drive, space, names: new Set() };
        for (const name of names) group.names.add(name);
        devices.set(row.DeviceId, group);
      }
      for (const [index, device] of [...devices.values()].entries()) {
        const id = 'volume.' + index;
        fields.push({ id, kind: 'status-card', label: tr('Storage') + ' ' + (index + 1) + ' · ' + device.drive });
        values[id] = tr.list([...device.names]) + '\n' + device.space;
      }
      return { schema: { version: 1, sections: [{ id: 'inventory', title: tr('Migration inventory'), fields }] },
        values, editableFields: [], baselineSnapshot: { page } };
    }
    if (page.startsWith('counts')) return statistics(page);
    if (page !== 'system') return activity(page, query);
    const [server, capacity] = await Promise.all([info(), storage()]);
    const name = server.ServerName || server.Id;
    /** @type {Record<string, unknown>} */
    const values = { server: [line([server.ProductName, server.Version, server.PackageName]),
      line([server.OperatingSystemDisplayName || server.OperatingSystem, server.SystemArchitecture]), server.Id].filter(Boolean).join('\n') };
    /** @type {Field[]} */
    const details = [{ id: 'server', label: name, kind: 'status-card' }];
    if (server.HasPendingRestart || server.IsShuttingDown) {
      details.push({ id: 'state', label: tr('Server status'), kind: 'status-card' });
      values.state = server.IsShuttingDown ? tr('Shutting down') : tr('Restart required');
    }
    if (!server.IsShuttingDown) {
      if (server.CanSelfRestart === true) details.push(action('restart', tr('Restart server'), tr('Restart {name} and interrupt active streams?', { name })));
      details.push(action('shutdown', tr('Shut down server'), tr('Stop {name}? You will need to start it again from the host.', { name })));
    }
    /** @type {Section[]} */
    const sections = [{ id: 'system', title: tr('Server information'), fields: details }];
    /** @type {Field[]} */
    const folders = [];
    /** @param {string} label @param {any} folder @param {unknown} [path] */
    function add(label, folder, path) {
      const location = folder?.Path || path;
      if (typeof location !== 'string' || !location) return;
      const id = 'storage:' + folders.length;
      const known = folder && (folder.FreeSpace >= 0 || folder.UsedSpace >= 0);
      folders.push({ id, label, kind: 'status-card' });
      const type = typeof folder?.StorageType === 'string' ? folder.StorageType : '';
      const drive = driveLabels.get(type);
      values[id] = [location, drive ? tr(drive) : type, known ? tr('Free {free} · Used {used}', { free: bytes(tr, folder.FreeSpace), used: bytes(tr, folder.UsedSpace) }) : '']
        .filter(Boolean).join('\n');
    }
    for (const [key, title] of paths) add(tr(title), capacity?.[key + 'Folder'], server[key + 'Path']);
    for (const library of capacity?.Libraries ?? []) {
      if (!Array.isArray(library?.Folders)) throw Error('response');
      for (const folder of library.Folders) add(library.Name || tr('Media library'), folder);
    }
    if (folders.length) sections.push({ id: 'storage', title: tr('Storage'), fields: folders });
    return { schema: { version: 1, sections }, values, baselineSnapshot: { page, id: server.Id, name } };
  }

  /** @param {string} id @param {Snapshot} baseline @param {() => void} consume
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, baseline, consume) {
    if (baseline.page !== 'system' || (id !== 'restart' && id !== 'shutdown')) throw Error('forbidden');
    // Restart accepts local network requests on some servers. Explicitly recheck
    // administrator access via a read that always requires elevation.
    const [server] = await Promise.all([info(), events(0, 1)]);
    if (server.Id !== baseline.id || (server.ServerName || server.Id) !== baseline.name || server.IsShuttingDown) throw Error('configuration-changed');
    if (id === 'restart' && server.CanSelfRestart !== true) throw Error('forbidden');
    consume();
    await request(id === 'restart' ? 'System/Restart' : 'System/Shutdown', { method: 'POST' });
    return { outcome: 'completed', refresh: false, message: id === 'restart' ? tr('Server restart requested.') : tr('Server shutdown requested.') };
  }

  return { load, act };
}
