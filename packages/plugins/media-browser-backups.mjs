// @ts-check
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{name: string, created: string, server: string, engine: string, includes: string[], revision?: string}} Archive */

/** @type {Field[]} */
const contents = [
  { id: 'Database', kind: 'switch', label: 'Database', labelKey: 'server:database' },
  { id: 'Metadata', kind: 'switch', label: 'Metadata', labelKey: 'server:metadata' },
  { id: 'Subtitles', kind: 'switch', label: 'Subtitles', labelKey: 'server:subtitles' },
  { id: 'Trickplay', kind: 'switch', label: 'Timeline previews', labelKey: 'server:trickplay' },
];

/** @param {any} entry @param {boolean} revisions @returns {Archive} */
function manifest(entry, revisions) {
  const name = typeof entry?.Path === 'string' && entry.Path.split(/[\\/]/).pop();
  if (!name || !/^[^:/\\\0\r\n]+\.zip$/i.test(name)
    || typeof entry.DateCreated !== 'string' || !Number.isFinite(Date.parse(entry.DateCreated))
    || typeof entry.ServerVersion !== 'string' || !entry.ServerVersion
    || typeof entry.BackupEngineVersion !== 'string' || !entry.BackupEngineVersion
    || contents.some(field => typeof entry.Options?.[field.id] !== 'boolean')
    || revisions && (typeof entry.ArchiveRevision !== 'string' || !/^[a-f0-9]{64}$/.test(entry.ArchiveRevision))) throw new Error('response');
  return { name, created: entry.DateCreated, server: entry.ServerVersion, engine: entry.BackupEngineVersion,
    includes: contents.filter(field => entry.Options[field.id]).map(field => field.id),
    ...(revisions && { revision: entry.ArchiveRevision }) };
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{backups?: 'required' | 'optional' | 'none', backupRevisions?: boolean}} options */
export function backupAdmin(tr, request, { backups = 'optional', backupRevisions = false }) {
  async function load() {
    if (backups === 'none') return;
    let response;
    try { response = await request(backupRevisions ? 'Backup?includeRevision=true' : 'Backup'); }
    catch (error) {
      const { status } = /** @type {{status?: number}} */ (error);
      if (backups === 'optional' && status && [404, 405, 501].includes(status)) return;
      throw error;
    }
    const list = await response.json();
    if (!Array.isArray(list)) throw new Error('response');
    const archives = list.map(entry => manifest(entry, backupRevisions));
    if (new Set(archives.map(row => row.name)).size !== archives.length) throw new Error('response');
    /** @type {Record<string, unknown>} */
    const values = { Database: true, Metadata: false, Subtitles: false, Trickplay: false };
    /** @type {Section[]} */
    const sections = [{ id: 'create', title: 'Create a backup', titleKey: 'server:createBackup', fields: [
      ...contents, { id: 'createBackup', kind: 'danger-action', label: 'Create backup', labelKey: 'server:create',
        confirmMessage: 'Create a backup with the selected contents?', confirmMessageKey: 'server:confirmCreate' },
    ] }];
    if (archives[0]) {
      values.archive = archives[0].name;
      /** @type {Field[]} */
      const fields = [{ id: 'archive', kind: 'select', label: 'Backup archive', labelKey: 'server:archive', required: true,
        options: archives.map(({ name }) => ({ value: name, label: name })) }];
      for (const [index, row] of archives.entries()) {
        const id = 'manifest.' + index;
        const selected = contents.filter(item => row.includes.includes(item.id)).map(item => tr(item.label));
        values[id] = [tr.timestamp(row.created), tr('Server {version}', { version: row.server }), tr('Backup engine {version}', { version: row.engine }),
          selected.length ? tr.list(selected) : tr('No optional data included.')].join('\n');
        fields.push({ id, kind: 'status-card', label: tr('Archive details'), visibleWhen: { fieldId: 'archive', equals: row.name } });
      }
      fields.push({ id: 'restoreBackup', kind: 'danger-action', label: 'Restore backup', labelKey: 'server:restore',
        confirmMessage: 'Replace the selected server data from this backup and reload the server?', confirmMessageKey: 'server:confirmRestore' });
      sections.push({ id: 'restore', title: 'Restore a backup', titleKey: 'server:restoreBackup', fields });
    }
    return { sections, values, archives };
  }

  /** @param {string} name @param {Snapshot} [baseline] */
  async function restoreRequest(name, baseline) {
    if (!/^[^:/\\\0\r\n]+\.zip$/i.test(name)) throw new Error('forbidden');
    const body = { ArchiveFileName: name };
    // Direct SDK commands have no list view. A form must refer to a displayed archive.
    if (!baseline) return body;
    const selected = Array.isArray(baseline.archives) && baseline.archives.find(entry => entry.name === name);
    if (!selected) throw new Error('forbidden');
    if (backupRevisions) {
      if (!/^[a-f0-9]{64}$/.test(selected.revision)) throw new Error('configuration-changed');
      return { ...body, ArchiveRevision: selected.revision };
    }
    // Servers without conditional restore still expose the current manifest.
    const response = await request('Backup/Manifest?' + new URLSearchParams({ path: name }));
    if (response.status === 204 || JSON.stringify(manifest(await response.json(), false)) !== JSON.stringify(selected))
      throw new Error('configuration-changed');
    return body;
  }

  /** @param {string} id @param {Snapshot} values @param {Snapshot} [baseline]
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, values, baseline) {
    if (backups === 'none' || baseline && !Array.isArray(baseline.archives)) throw new Error('forbidden');
    const create = id === 'createBackup';
    try {
      let payload;
      if (create) payload = Object.fromEntries(contents.map(item => [item.id, values[item.id] === true]));
      else if (id === 'restoreBackup' && typeof values.archive === 'string') payload = await restoreRequest(values.archive, baseline);
      else throw new Error('forbidden');
      const response = await request(create ? 'Backup/Create' : 'Backup/Restore',
        { method: 'POST', body: JSON.stringify(payload), timeoutMs: 15 * 60_000 });
      await response.body?.cancel();
    } catch (error) {
      const { status, reason } = /** @type {{ status?: number, reason?: string }} */ (error);
      if (!create && status === 404) throw new Error('configuration-changed');
      if (status === 422) return { outcome: 'blocked', messageCode: 'backup.' + (reason || 'invalid_backup'),
        message: 'The server rejected the backup archive or its storage volume (HTTP 422).' };
      if (status === 409) return { outcome: 'blocked', messageCode: 'backup.conflict', refresh: true,
        message: 'The backup conflicts with another operation or a changed source file (HTTP 409).' };
      throw error;
    }
    return create ? { outcome: 'completed', messageCode: 'backup.created', message: 'Backup created.' }
      : { outcome: 'completed', messageCode: 'backup.restore_accepted', message: 'Restore accepted. Reloading the server.', refresh: false };
  }
  return { load, act };
}
