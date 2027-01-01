// @ts-check
import { strongETag } from './media-browser-configuration.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{name: string, created: string, server: string, engine: string, includes: string[]}} Archive */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {{location?:string, warning?:string, section?:Section, values?:Record<string, unknown>, tag?:string}} StorageReview */
/** @typedef {{
 *   load:(tr:Translate, response:Response, archives:Archive[], selected?:string)=>Promise<StorageReview | undefined>,
 *   copy:(tr:Translate, name:string, tag:string)=>Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>
 * }} BackupExport */

/** @type {Field[]} */
const contents = [
  { id: 'Database', kind: 'switch', label: 'Database', labelKey: 'server:database' },
  { id: 'Metadata', kind: 'switch', label: 'Metadata', labelKey: 'server:metadata' },
  { id: 'Subtitles', kind: 'switch', label: 'Subtitles', labelKey: 'server:subtitles' },
  { id: 'Trickplay', kind: 'switch', label: 'Timeline previews', labelKey: 'server:trickplay' },
];

/** @param {any} entry @returns {Archive} */
function manifest(entry) {
  const name = typeof entry?.Path === 'string' && entry.Path.split(/[\\/]/).pop();
  if (!name || !/^[^:/\\\0\r\n]+\.zip$/i.test(name)
    || typeof entry.DateCreated !== 'string' || !Number.isFinite(Date.parse(entry.DateCreated))
    || typeof entry.ServerVersion !== 'string' || !entry.ServerVersion
    || typeof entry.BackupEngineVersion !== 'string' || !entry.BackupEngineVersion
    || contents.some(field => typeof entry.Options?.[field.id] !== 'boolean')) throw new Error('response');
  return { name, created: entry.DateCreated, server: entry.ServerVersion, engine: entry.BackupEngineVersion,
    includes: contents.filter(field => entry.Options[field.id]).map(field => field.id) };
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{backups?: 'required' | 'optional' | 'none', restoreArchive?:(name:string, headers?:HeadersInit)=>Promise<boolean>,
 *   backupExport?:BackupExport, backupHelp?:(translate:Translate, savedName?:string, storage?:StorageReview)=>{title:string, text:string}}} options */
export function backupAdmin(tr, request, { backups = 'optional', restoreArchive, backupHelp, backupExport }) {
  /** @type {Archive | undefined} */
  let created;
  async function load() {
    if (backups === 'none') return;
    let response;
    try { response = await request('Backup'); }
    catch (error) {
      const { status } = /** @type {{status?: number}} */ (error);
      if (backups === 'optional' && status && [404, 405, 501].includes(status)) return;
      throw error;
    }
    const list = await response.json();
    if (!Array.isArray(list)) throw new Error('response');
    const archives = list.map(manifest);
    const tag = backups === 'required' ? strongETag(response) : undefined;
    if (new Set(archives.map(row => row.name)).size !== archives.length) throw new Error('response');
    /** @type {Record<string, unknown>} */
    const values = { Database: true, Metadata: false, Subtitles: false, Trickplay: false };
    // Another administrator can finish a different backup first. Only show
    // the file confirmed by both the manifest and this refreshed listing.
    const saved = archives.find(row => created && sameManifest(row, created));
    const storage = await backupExport?.load(tr, response, archives, saved?.name);
    const help = backupHelp?.(tr, saved?.name, storage);
    if (help) values.backupHelp = help.text;
    /** @type {Section[]} */
    const sections = [{ id: 'create', title: 'Create a backup', titleKey: 'server:createBackup', fields: [
      ...contents,
      ...help ? [{ id: 'backupHelp', kind: /** @type {const} */ ('status-card'), label: help.title }] : [],
      { id: 'createBackup', kind: 'danger-action', label: 'Create backup', labelKey: 'server:create',
        confirmMessage: 'Create a backup with the selected contents?', confirmMessageKey: 'server:confirmCreate' },
    ] }];
    if (storage?.section) {
      sections.push(storage.section);
      Object.assign(values, storage.values);
    }
    if (archives[0]) {
      values.archive = saved?.name ?? archives[0].name;
      /** @type {Field[]} */
      const fields = [{ id: 'archive', kind: 'select', label: 'Backup archive', labelKey: 'server:archive', required: true,
        options: archives.map(({ name }) => ({ value: name, label: name })) }];
      for (const [index, row] of archives.entries()) {
        const id = 'manifest.' + index;
        const selected = contents.filter(item => row.includes.includes(item.id)).map(item => tr(item.label));
        values[id] = [tr.timestamp(row.created), row.name, tr('Server {version}', { version: row.server }), tr('Backup engine {version}', { version: row.engine }),
          selected.length ? tr.list(selected) : tr('No optional data included.')].join('\n');
        fields.push({ id, kind: 'status-card', label: tr('Archive details'), visibleWhen: { fieldId: 'archive', equals: row.name } });
      }
      fields.push({ id: 'restoreBackup', kind: 'danger-action', label: 'Restore backup', labelKey: 'server:restore', confirmVisibleStatus: true,
        confirmMessage: 'Replace the selected server data from this backup and reload the server?', confirmMessageKey: 'server:confirmRestore' });
      sections.push({ id: 'restore', title: 'Restore a backup', titleKey: 'server:restoreBackup', fields });
    }
    created = undefined;
    return { sections, values, archives, tag, exportTag: storage?.tag };
  }

  /** @param {Archive} left @param {Archive} right */
  function sameManifest(left, right) {
    return left.name === right.name && left.created === right.created && left.server === right.server &&
      left.engine === right.engine && left.includes.join(',') === right.includes.join(',');
  }

  /** @param {Archive} selected */
  async function savedManifest(selected) {
    const response = await request('Backup/Manifest?' + new URLSearchParams({ path: selected.name }), { cache: 'no-store' });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return false;
    }
    return sameManifest(selected, manifest(await response.json()));
  }

  /** @param {Response} response @param {Snapshot} options @param {Snapshot} [baseline] */
  async function verifyCreation(response, options, baseline) {
    created = undefined;
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return false;
    }
    try {
      const archive = manifest(await response.json());
      if (contents.some(field => archive.includes.includes(field.id) !== options[field.id]) ||
          Array.isArray(baseline?.archives) && baseline.archives.some(row => row.name === archive.name)) return false;
      if (!await savedManifest(archive)) return false;
      created = archive;
      return true;
    } catch (error) {
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (status === 401 || status === 403 || error instanceof Error && error.message === 'unauthorized') throw error;
      // The write was already accepted. Never repeat it to resolve a lost
      // receipt, missing archive, unreadable manifest or transport failure.
      return false;
    }
  }

  /** @param {string} name @param {Snapshot} [baseline] */
  async function restoreHeaders(name, baseline) {
    if (!/^[^:/\\\0\r\n]+\.zip$/i.test(name)) throw new Error('forbidden');
    // Direct SDK commands have no list view. A form must refer to a displayed archive.
    if (!baseline) return;
    const selected = Array.isArray(baseline.archives) && baseline.archives.find(entry => entry.name === name);
    if (!selected) throw new Error('forbidden');
    if (backups === 'required') {
      if (typeof baseline.backupTag !== 'string') throw new Error('configuration-changed');
      return { 'If-Match': baseline.backupTag };
    }
    if (!await savedManifest(selected)) throw new Error('configuration-changed');
  }

  /** @param {string} id @param {Snapshot} values @param {Snapshot} [baseline]
   * @param {() => void} [consume]
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, values, baseline, consume) {
    if (backups === 'none' || baseline && !Array.isArray(baseline.archives)) throw new Error('forbidden');
    const create = id === 'createBackup';
    try {
      let payload, headers;
      if (create) {
        if (Object.entries(values).some(([key, value]) => typeof value !== 'boolean' || !contents.some(item => item.id === key)))
          throw new Error('invalid-setting');
        payload = Object.fromEntries(contents.map(item => [item.id, values[item.id] === true]));
      }
      else if (id === 'copyBackup' && backupExport && typeof values.copyArchive === 'string' && typeof baseline?.exportTag === 'string') {
        await restoreHeaders(values.copyArchive, baseline);
        consume?.();
        return await backupExport.copy(tr, values.copyArchive, baseline.exportTag);
      }
      else if (id === 'restoreBackup' && typeof values.archive === 'string') {
        headers = await restoreHeaders(values.archive, baseline);
        if (restoreArchive) {
          consume?.();
          if (await restoreArchive(values.archive, headers)) return { outcome: 'completed', messageCode: 'backup.restored',
            message: 'Restore complete. The server restarted and confirmed the restored data.', refresh: true };
          return { outcome: 'blocked', messageCode: 'backup.restore_unconfirmed', refresh: false,
            message: 'Restore could not be confirmed. Reconnect and check your library before trying again.' };
        }
        payload = { ArchiveFileName: values.archive };
      }
      else throw new Error('forbidden');
      consume?.();
      const response = await request(create ? 'Backup/Create' : 'Backup/Restore',
        { method: 'POST', headers, body: JSON.stringify(payload), timeoutMs: 15 * 60_000 });
      if (create) {
        if (!await verifyCreation(response, payload, baseline)) return { outcome: 'blocked', messageCode: 'backup.unverified',
          refresh: true, message: 'Could not verify the saved backup. Check the archive list before trying again.' };
      } else await response.body?.cancel();
    } catch (error) {
      const { status, reason } = /** @type {{ status?: number, reason?: string }} */ (error);
      if (!create && status === 404) throw new Error('configuration-changed');
      if (create && status === 500 && reason === 'library_scan') return { outcome: 'blocked', messageCode: 'backup.library_scan',
        refresh: true, message: 'Wait for the library scan to finish, then create the backup again.' };
      if (status === 422) return { outcome: 'blocked', messageCode: 'backup.' + (reason || 'invalid_backup'), ...(consume && { refresh: true }),
        message: 'The server rejected the backup archive or its storage volume (HTTP 422).' };
      if (status === 409 || status === 412) return { outcome: 'blocked', messageCode: 'backup.conflict', refresh: true,
        message: 'The backup conflicts with another operation or a changed source file.' };
      throw error;
    }
    return create ? { outcome: 'completed', messageCode: 'backup.created', message: 'Backup created.' }
      : { outcome: 'completed', messageCode: 'backup.restore_accepted', message: 'Restore accepted. Reloading the server.', refresh: false };
  }
  return { load, act };
}
