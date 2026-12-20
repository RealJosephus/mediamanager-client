// @ts-check
import { action } from './media-browser-controls.mjs';
import { privateLogText } from './media-browser-logs.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */

const activityLimit = 50;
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
  return page === 'system' || page === 'activity' || /^activity:[1-9]\d{0,9}$/.test(page);
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ storageInfo?: boolean }} [options] */
export function systemAdmin(tr, request, { storageInfo = true } = {}) {
  async function info() {
    const data = await (await request('System/Info')).json();
    if (typeof data?.Id !== 'string' || !data.Id || typeof data.ServerName !== 'string') throw Error('response');
    return data;
  }

  /** @param {number} start @param {number} limit */
  async function events(start, limit) {
    const query = new URLSearchParams({ StartIndex: String(start), Limit: String(limit) });
    const data = await (await request('System/ActivityLog/Entries?' + query)).json();
    if (!Array.isArray(data?.Items) || !Number.isSafeInteger(data.TotalRecordCount) || data.TotalRecordCount < 0) throw Error('response');
    return data;
  }

  /** @param {string} page @returns {Promise<State>} */
  async function activity(page) {
    const offset = page === 'activity' ? 0 : Number(page.slice(9));
    if (offset > 2147483647 || !Number.isSafeInteger(offset)) throw Error('forbidden');
    const { Items, TotalRecordCount } = await events(offset, activityLimit);
    /** @type {Field[]} */
    const fields = [];
    /** @type {Record<string, unknown>} */
    const values = {};
    for (const [i, event] of Items.entries()) {
      if (!event || typeof event.Name !== 'string') throw Error('response');
      const id = 'event:' + i;
      const severity = ['Information', 'Warning', 'Error', 'Critical'].includes(event.Severity) ? tr(event.Severity) : event.Severity;
      fields.push({ id, label: line([tr.timestamp(event.Date), severity]) || event.Type || tr('Activity'), kind: 'status-card' });
      values[id] = privateLogText([...new Set([event.Name, event.ShortOverview, event.Overview].filter(item => typeof item === 'string' && item))].join('\n'));
    }
    if (!fields.length) {
      fields.push({ id: 'empty', label: tr('Activity'), kind: 'status-card', statusKey: 'server:noEntries' });
      values.empty = 'No entries available.';
    }
    const next = offset + Items.length;
    return { schema: { version: 1, sections: [{ id: 'activity', title: tr('Activity'), fields }] },
      pages: Items.length && next < TotalRecordCount ? [{ value: 'activity:' + next, label: tr('Older activity') }] : [],
      values, baselineSnapshot: { page } };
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

  /** @param {string} page @returns {Promise<State>} */
  async function load(page) {
    if (!systemPage(page)) throw Error('forbidden');
    if (page !== 'system') return activity(page);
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

  /** @param {string} id @param {Snapshot} baseline @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, baseline) {
    if (baseline.page !== 'system' || (id !== 'restart' && id !== 'shutdown')) throw Error('forbidden');
    // Restart accepts local network requests on some servers. Explicitly recheck
    // administrator access via a read that always requires elevation.
    const [server] = await Promise.all([info(), events(0, 1)]);
    if (server.Id !== baseline.id || (server.ServerName || server.Id) !== baseline.name || server.IsShuttingDown) throw Error('configuration-changed');
    if (id === 'restart' && server.CanSelfRestart !== true) throw Error('forbidden');
    await request(id === 'restart' ? 'System/Restart' : 'System/Shutdown', { method: 'POST' });
    return { outcome: 'completed', refresh: false, message: id === 'restart' ? tr('Server restart requested.') : tr('Server shutdown requested.') };
  }

  return { load, act };
}
