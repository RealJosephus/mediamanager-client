// @ts-check
import { strongETag } from '../media-browser-configuration.mjs';

const uncertain = new Set([408, 502, 503, 504]);

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-backups.mjs').BackupExport} */
export function managedBackupExport(request) {
  /** @type {{name:string, tag:string, digest:string, size:string}|undefined} */
  let receipt;
  return {
    async load(tr, response, archives, selected) {
      if (response.headers.get('X-MediaManager-Backup-Storage') !== '1') return;
      const storage = await request('Backup/Export', { cache: 'no-store' });
      const info = await storage.json(), tag = strongETag(storage);
      if (info?.ArchiveTag !== strongETag(response)) throw new Error('configuration-changed');
      if (typeof info.Directory !== 'string' || !info.Directory || typeof info.LocalSameVolume !== 'boolean' ||
          typeof info.Configured !== 'boolean' || typeof info.Available !== 'boolean' ||
          info.Available && (!info.Configured || typeof info.Target !== 'string' || !info.Target || typeof info.SameVolume !== 'boolean'))
        throw new Error('response');
      const risk = tr('On the same volume. A drive failure can destroy both copies.');
      const location = info.Directory + (info.Directory.includes('\\') ? '\\' : '/');
      const warning = [info.LocalSameVolume && risk,
        !info.Configured && tr('For a second copy, set MEDIAMANAGER_BACKUP_EXPORT to a mounted folder and restart the server.'),
        info.Configured && !info.Available && tr('Copy destination unavailable. Check the mount and permissions, then restart the server.')
      ].filter(Boolean).join('\n');
      if (!info.Available || !archives[0]) return { location, warning };
      if (receipt?.tag !== tag) receipt = undefined;
      const values = {
        copyArchive: selected ?? receipt?.name ?? archives[0].name,
        copyTarget: [info.Target, info.SameVolume ? risk : tr('Check that the destination is on another machine.')].join('\n'),
        ...receipt && { copyReceipt: [receipt.name, tr('{size} bytes', { size: receipt.size }), 'SHA-256', receipt.digest].join('\n') },
      };
      /** @type {import('../../plugin-sdk/src/index.ts').UiSchemaField[]} */
      const fields = [
        { id: 'copyArchive', kind: 'select', label: 'Backup archive', labelKey: 'server:archive', required: true,
          options: archives.map(row => ({ value: row.name, label: tr.timestamp(row.created) + ' · ' + row.name })) },
        { id: 'copyTarget', kind: 'status-card', label: tr('Copy destination') },
      ];
      // Include the exact file and scope in the confirmation on every host.
      for (const [index, row] of archives.entries()) {
        const key = 'copyDetails.' + index;
        Object.assign(values, { [key]: [row.name, tr.timestamp(row.created), tr('Server {version}', { version: row.server }),
          row.includes.length ? tr.list(row.includes.map(field => tr(field === 'Trickplay' ? 'Timeline previews' : field))) :
            tr('No optional data included.')].join('\n') });
        fields.push({ id: key, kind: 'status-card', label: tr('Archive details'), visibleWhen: { fieldId: 'copyArchive', equals: row.name } });
      }
      if (receipt) fields.push({ id: 'copyReceipt', kind: 'status-card', label: tr('Last verified copy'),
        visibleWhen: { fieldId: 'copyArchive', equals: receipt.name } });
      fields.push({ id: 'copyBackup', kind: 'danger-action', label: tr('Copy and verify'), confirmVisibleStatus: true,
        confirmMessage: tr('Copy this ZIP to the displayed folder and verify it? Existing files will be kept.') });
      return { location, warning, tag, values, section: { id: 'backupCopy', title: tr('Copy a backup'), fields } };
    },
    async copy(tr, name, tag) {
      receipt = undefined;
      const options = { headers: { 'If-Match': tag }, timeoutMs: 15 * 60_000 };
      try {
        let result;
        try {
          const response = await request('Backup/Export', { ...options, method: 'POST',
            body: JSON.stringify({ ArchiveFileName: name }) });
          if (response.status !== 200) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error('response');
          }
          result = await response.json().catch(() => { throw new Error('request'); });
        } catch (error) {
          const status = /** @type {{status?:number}} */ (error)?.status;
          if (!(error instanceof Error) || error.message !== 'request' ||
              status !== undefined && !uncertain.has(status)) throw error;
          // A lost receipt may follow successful publication. Only read the
          // reviewed file and destination, never repeat the copy automatically.
          const query = new URLSearchParams({ ArchiveFileName: name });
          const verified = await request('Backup/Export?' + query, { ...options, method: 'GET', cache: 'no-store' });
          result = await verified.json();
          if (verified.status !== 200 || strongETag(verified) !== tag || result?.AlreadyPresent !== true)
            throw new Error('response');
        }
        if (result?.ArchiveFileName !== name || typeof result.Bytes !== 'string' ||
            !/^[1-9][0-9]{0,18}$/.test(result.Bytes) || typeof result.Sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(result.Sha256) ||
            typeof result.AlreadyPresent !== 'boolean') throw new Error('response');
        receipt = { name, tag, digest: result.Sha256, size: result.Bytes };
        return { outcome: 'completed', refresh: true, message: result.AlreadyPresent
          ? tr('Existing copy verified.') : tr('Backup copied and verified.') };
      } catch (error) {
        const status = /** @type {{status?:number}} */ (error)?.status;
        if (status === 401 || status === 403 || error instanceof Error && ['forbidden', 'unauthorized'].includes(error.message)) throw error;
        const message = status === 507 ? tr('Not enough space at the destination.') :
          status === 422 ? tr('Cannot save the copy. Check write permissions and hard link support at the destination.') :
          status === 409 || status === 412 ? tr('The backup or destination changed. Check for a conflicting file before retrying.') :
          tr('Copy unconfirmed. Check the destination. Copy again to verify an existing file.');
        return { outcome: 'blocked', message, refresh: true };
      }
    },
  };
}
