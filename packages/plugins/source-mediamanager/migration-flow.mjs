// @ts-check
import { localize } from '../localize.mjs';
import labels from '../media-browser-labels.mjs';
import access from '../access-labels.mjs';
import messages from './migration-labels.mjs';
import { migrationRoute } from './migration-route.mjs';
import { chooseEmbyAccount, reviewEmbyAccounts, uploadEmbyAccounts } from './migration-accounts.mjs';
import { connectionCopy, serverPage } from '../connection-copy.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceConnectionPage} Page */
/** @typedef {import('../../plugin-sdk/src/index.ts').ConnectionBlock} Block */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceConnectionFlow} Flow */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */
/** @typedef {{id:string,name:string,administrator?:boolean,canKeepPassword?:boolean}} Account */
/** @typedef {{count:number,bytes:string}} DatabaseUsage */
/** @typedef {{kind:string,bytes:string,allocatedBytes?:string}} StoredFiles */
/** @typedef {{availableBytes?:string,files:StoredFiles[],earlierFiles?:StoredFiles[]}} Volume */
/** @typedef {{program?:string,folders:{role:string,location:string,path:string,volume?:number}[],volumes?:Volume[],
 * earlierCatalogs?:{verified:number,unavailable:number}}} Preservation */
/** @typedef {{identityRoot:string, root:string, status:string, ready?:boolean, rcloneMount?:string,returnAction?:string}} Folder */
/** @typedef {{output:string,schema?:string,serverId?:string,restoredServerId?:string,mediaReview:string[]}} MountReceipt */
/** @typedef {{workspace:string,receiver?:string,instanceReceiver?:string,template?:boolean,templatePath?:string,installations?:string[],suggestedName?:string,
 *   canMapMetadata?:boolean,metadataPath?:string,canHandoff?:boolean,originalCatalog?:boolean}} Locations */
/** @typedef {{source:string,output:string,schema:string,serverId:string,restoredServerId?:string,originalLogins?:boolean,metadata?:string,metadataMode:string,
 * metadataOutput?:string,metadataBytes?:string,metadataFiles?:number,metadataFormats?:Record<string,number>,databaseMode?:string,
 * databaseBytes?:string,availableBytes:string,estimatedCopyBytes?:string,copySpaceWarning?:boolean,
 * retainedPostgresBytes?:string,retainedEmbyBytes?:string,earlierPostgres?:DatabaseUsage,setupPostgres?:DatabaseUsage,
 * embyAccounts:Account[],managerAccounts:Account[],template?:string,receiver?:string,wholeInstance?:boolean,resuming?:boolean,
 * currentOwner?:string,pendingLogins?:number,preservation?:Preservation,
 * storage?:{ready:boolean,folders:Folder[],unsupported:number}}} Review */

/** @param {unknown} value */
function clean(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '\uFFFD');
}
/** @param {string} bytes */
function capacity(bytes) {
  const size = Number(bytes);
  if (size >= 2 ** 30) return (size / 2 ** 30).toFixed(2) + ' GiB';
  if (size >= 2 ** 20) return (size / 2 ** 20).toFixed(2) + ' MiB';
  return size >= 1024 ? (size / 1024).toFixed(1) + ' KiB' : size + ' B';
}

// Only the sealed report on the server contains identifiers, paths and
// evidence. Render a fixed vocabulary, even for an untrusted response.
const reviewActions = {
  conflict: 'Conflicting edits. Compare both copies before choosing which to keep.',
  missing: 'Missing files. Restore the files or correct the mount paths.',
  external: 'External references. Check access from the destination service.',
  'origin-only': 'Only in the original. Keep the original data for a return transfer.',
  'requires-action': 'Manual changes. Review the affected fields in the private report.',
  inferred: 'Estimated values. Check the chapter and credit markers.',
  retained: 'Preserved values. Check the imported markers in playback.',
};
const descriptionLimit = 8150;
const accountAdvice = 'Set passwords and check library access before enabling these accounts.';
const originGroups = {
  library: 'Library structure', sortTitles: 'Sort titles', fieldLocks: 'Field locks', metadata: 'Other metadata',
  artwork: 'Artwork', tracks: 'Media tracks', chapters: 'Chapter markers', accounts: 'Account settings',
  history: 'Viewing and search history', other: 'Other records',
};

/** @param {any} result @param {(key:string)=>string} tr @param {boolean} toEmby */
function exchangeReview(result, tr, toEmby) {
  const counts = result.issueCounts;
  const notes = result.playbackNotes ?? 0;
  const entries = Object.entries(reviewActions);
  if (!counts || Object.keys(counts).length !== entries.length ||
    !entries.every(([key]) => Number.isSafeInteger(counts[key]) && counts[key] >= 0) ||
    !Number.isSafeInteger(result.issues) || entries.reduce((sum, [key]) => sum + counts[key], 0) !== result.issues ||
    counts.conflict !== result.conflicts || !Number.isSafeInteger(result.loginReviews) ||
    result.loginReviews < 0 || result.loginReviews > counts['requires-action'] ||
    !Number.isSafeInteger(notes) || notes < 0 || notes > counts['origin-only'] + counts.inferred + counts.retained) throw Error('response');
  const rows = result.loginReviews ? [result.loginReviews + ' · ' + tr(toEmby
    ? 'These users have no previous Emby login. In Emby, set a password and check library access before enabling each account.'
    : accountAdvice)] : [];
  for (const [key, message] of entries) {
    const count = counts[key] - (key === 'requires-action' ? result.loginReviews : 0);
    if (count) rows.push(count + ' · ' + tr(message));
    if (key !== 'origin-only' || result.originOnlyCounts === undefined) continue;
    const groups = result.originOnlyCounts;
    if (!groups || typeof groups !== 'object' || Array.isArray(groups) ||
      Object.keys(groups).some(group => !Object.hasOwn(originGroups, group) ||
        !Number.isSafeInteger(groups[group]) || groups[group] <= 0) ||
      Object.keys(groups).reduce((sum, group) => sum + groups[group], 0) !== count) throw Error('response');
    for (const [group, label] of Object.entries(originGroups)) {
      if (Object.hasOwn(groups, group)) rows.push('• ' + tr(label) + ' · ' + groups[group]);
    }
  }
  return rows.join('\n');
}

/** @param {string} locale */
export function importChoice(locale) {
  const tr = localize(messages, locale);
  /** @type {Field} */
  const field = { id: 'initialLibrary', kind: 'select', label: tr('Starting library'), defaultValue: 'empty', required: true,
    options: [{ value: 'empty', label: tr('Set up a new server') },
      { value: 'from-jellyfin', label: tr('Import from Jellyfin') }, { value: 'from-emby', label: tr('Import from Emby') },
      { value: 'from-backup', label: tr('Restore from a backup') }] };
  /** @type {Page['choiceHints']} */
  const choiceHints = [
    { icon: 'plus', description: tr('Create an administrator and choose your media folders.') },
    { icon: 'library', description: tr('Bring your libraries, users and watch history from Jellyfin.') },
    { icon: 'server', description: tr('Use an existing Emby data folder and its media.') },
    { icon: 'history', description: tr('Recover your server from a MediaManager backup.') },
  ];
  return { field, choiceHints };
}

/** @param {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext & { startupName?: string }} context
 * @param {(body:object, signal:AbortSignal) => Promise<any>} send @param {boolean} [firstRun]
 * @param {(signal:AbortSignal) => Promise<import('../../plugin-sdk/src/index.ts').SourceAdminState>} [inventory]
 * @param {(expected:string, signal:AbortSignal) => Promise<'ready'|'previous'|'other'|'ambiguous'>} [probe]
 * @param {() => Promise<Page>} [returnToSetup]
 * @returns {Flow} */
export function migrationFlow(context, send, firstRun = false, inventory, probe, returnToSetup) {
  const direction = context.guideTopic, address = context.address;
  if (!direction || !address) throw Error('address');
  let serverName = context.startupName;
  const translate = localize({ ...labels, ...access, ...messages }, context.locale);
  /** @param {string} key */
  const tr = key => {
    const text = translate(key);
    return text === key && Object.hasOwn(messages, key) ? messages[key]?.[0] ?? text : text;
  };
  const fresh = direction === 'create';
  const recovering = direction === 'from-backup';
  if (recovering && !firstRun) throw Error('forbidden');
  const returning = direction.startsWith('to-');
  const product = direction.endsWith('jellyfin') ? 'Jellyfin' : 'Emby';
  /** @param {Preservation | undefined} review @param {string | undefined} copies */
  function protection(review, copies) {
    if (review === undefined) return { notice: '', inventory: '', rows: [] };
    const roles = new Map([
      ['source', tr('Program data')], ['configuration', tr('Configuration')], ['catalog', 'SQLite'],
      ['metadata', tr('Metadata')], ['destination', tr('New folder')], ['template', 'Emby'],
      ['templateConfiguration', 'Emby · ' + tr('Configuration')], ['templateCatalog', 'Emby SQLite'],
      ['templateMetadata', 'Emby · ' + tr('Metadata')],
    ]);
    const locations = new Map([
      ['host', 'Host filesystem'], ['mounted', 'Mounted storage'], ['memory', 'Temporary memory'],
      ['container', 'Container filesystem'], ['program', 'In the program folder'], ['unknown', 'Unknown'],
    ]);
    if (!review || !Array.isArray(review.folders) || review.folders.length > roles.size ||
      review.program !== undefined && typeof review.program !== 'string') throw Error('response');
    if (review.volumes !== undefined && !Array.isArray(review.volumes)) throw Error('response');
    /** @param {string} bytes */
    const size = bytes => {
      if (typeof bytes !== 'string' || !/^\d{1,24}$/u.test(bytes)) throw Error('response');
      return capacity(bytes);
    };
    const earlier = review.earlierCatalogs;
    if (earlier !== undefined && (!earlier || !Number.isSafeInteger(earlier.verified) || earlier.verified < 0 ||
      !Number.isSafeInteger(earlier.unavailable) || earlier.unavailable < 0 || !earlier.verified && !earlier.unavailable))
      throw Error('response');
    let hasCatalog = false;
    const groups = (review.volumes ?? []).map((volume, index) => {
      const kinds = new Map([
        ['catalog', 'SQLite'], ['metadata', tr('Metadata')], ['journal', tr('SQLite journals')],
        ['templateCatalog', 'Emby SQLite'], ['templateMetadata', 'Emby · ' + tr('Metadata')],
        ['templateJournal', 'Emby · ' + tr('SQLite journals')],
      ]);
      if (!volume || !Array.isArray(volume.files) || volume.files.length > kinds.size) throw Error('response');
      const rows = [tr('Storage volume') + ' ' + (index + 1)];
      if (volume.availableBytes !== undefined) rows.push(tr('Free space') + ' · ' + size(volume.availableBytes));
      /** @param {StoredFiles[]} files @param {Map<string,string>} labels */
      const addFiles = (files, labels) => {
        for (const file of files) {
          const label = labels.get(file?.kind);
          if (!label) throw Error('response');
          labels.delete(file.kind);
          rows.push(label + ' · ' + tr('File size') + ' ' + size(file.bytes) +
            (file.allocatedBytes === undefined ? '' : ' · ' + tr('Size on disk') + ' ' + size(file.allocatedBytes)));
        }
      };
      addFiles(volume.files, kinds);
      if (volume.earlierFiles !== undefined) {
        if (!earlier?.verified || !Array.isArray(volume.earlierFiles) || !volume.earlierFiles.length ||
            volume.earlierFiles.length > 3) throw Error('response');
        addFiles(volume.earlierFiles, new Map([
          ['earlierJellyfin', 'Jellyfin · ' + tr('Earlier SQLite catalogs')],
          ['earlierEmby', 'Emby · ' + tr('Earlier SQLite catalogs')],
          ['earlierJournal', tr('Earlier SQLite journals')],
        ]));
        if (volume.earlierFiles.some(file => file.kind !== 'earlierJournal')) hasCatalog = true;
      }
      return rows;
    });
    if (hasCatalog !== !!earlier?.verified) throw Error('response');
    /** @type {string[]} */
    const inventory = [];
    const risks = [];
    if (earlier?.verified) inventory.push(tr('Earlier SQLite catalogs') + ' (' + earlier.verified + ')');
    if (!firstRun && review.program) inventory.push(tr('MediaManager program folder') + '\n' + clean(review.program));
    for (const folder of review.folders) {
      const label = roles.get(folder?.role), location = locations.get(folder?.location);
      if (!label || !location || typeof folder.path !== 'string' || !folder.path.trim()) throw Error('response');
      roles.delete(folder.role);
      const entry = label + ' · ' + tr(location);
      const { volume } = folder;
      if (volume !== undefined && !Number.isSafeInteger(volume)) throw Error('response');
      const rows = volume === undefined ? inventory : groups[volume];
      if (!rows) throw Error('response');
      if (folder.role === 'destination' && volume !== undefined && copies !== undefined)
        rows.push(tr('Estimated database and metadata copies') + ' · ' + size(copies));
      rows.push(entry + '\n' + clean(folder.path));
      if (['memory', 'program', 'container', 'unknown'].includes(folder.location)) risks.push(entry);
    }
    if (roles.has('destination')) throw Error('response');
    const notice = [
      tr('Before uninstalling, check which folders and volumes will be removed. Protect your data, PostgreSQL and keys.'),
      earlier?.unavailable && tr('Unverified catalogs excluded from these sizes') + ' · ' + earlier.unavailable,
      earlier && tr('Keep earlier databases until you verify the return to the original server. They may contain settings or records needed for recovery.'),
      ...risks, risks.length && tr('Verify persistent storage before removing the program or container.'),
    ].filter(Boolean).join('\n');
    // Keep each label with its entire path. Repeat the volume number on
    // every row if a volume spans several review pages.
    const sections = [inventory, ...groups];
    /** @type {Block[]} */
    const rows = sections.flatMap((lines, index) => {
      const label = index ? lines[0] : tr('Storage on this server');
      return lines.slice(index ? 1 : 0).map(text => ({ kind: /** @type {const} */ ('path'), label, text }));
    });
    return { notice, inventory: sections.filter(lines => lines.length).map(lines => lines.join('\n')).join('\n\n'), rows };
  }
  /** @param {Folder} f */
  function mediaPath(f) {
    const original = clean(f.identityRoot), current = clean(f.root);
    const location = f.status === 'virtual' ? tr('Check the storage connections for this virtual folder.') :
      current + ' · ' + tr(f.status) + (f.rcloneMount ? ' · rclone ' + clean(f.rcloneMount) : '');
    if (!returning) return original === current ? location : original + ' → ' + location;
    if (f.returnAction === 'restore-original-path') {
      return 'MediaManager · ' + location + '\n' + product + ' · ' + original + '\n' +
        tr('Restore the original path before scanning');
    }
    return location + (f.rcloneMount ? '\n' + tr('Keep this mount available to the destination service.') : '');
  }
  // Two full filesystem paths can exceed the text limit together. In
  // that case number the two ends of the mapping and keep each path whole.
  /** @param {Folder} folder @param {number} index @param {string} text @param {number} [limit] @returns {Block[]} */
  function folderBlocks(folder, index, text, limit = 8000) {
    const remount = folder.returnAction === 'restore-original-path' && returning;
    const kind = folder.status !== 'readable' || remount ? 'warning' : 'path';
    if (text.length <= limit) return [{ kind, text }];
    const label = tr('Server folder') + ' ' + (index + 1) + ' · ';
    /** @type {Block[]} */
    const blocks = [
      { kind, label: label + tr('Source'), text: clean(returning ? folder.root : folder.identityRoot) },
      { kind, label: label + tr('Destination'), text: clean(returning ? folder.identityRoot : folder.root) },
      { kind, label: tr('Server folder') + ' ' + (index + 1), text: [tr(folder.status),
        remount && tr('Restore the original path before scanning')].filter(Boolean).join('\n') },
    ];
    if (folder.rcloneMount) blocks.push({ kind: 'path', label: label + 'rclone', text: clean(folder.rcloneMount) });
    return blocks;
  }
  /** @param {string | undefined} previous */
  const signIn = previous => recovering ? tr('After switching, sign in with the account and password from the backup.')
    : previous && direction === 'from-emby'
    ? tr('This restores your previous MediaManager accounts. Sign in with your previous MediaManager password after switching.') +
      '\nMediaManager · ' + clean(previous)
    : direction === 'to-emby'
    ? tr('Existing Emby accounts keep their Emby passwords and access rules. Password changes in MediaManager stay here.')
    : firstRun && direction === 'from-emby' ? tr('After switching, sign in with your original Emby account.')
    : direction === 'from-jellyfin' ? tr('After switching, sign in with a Jellyfin account from the imported server.') : '';
  /** @param {number | undefined} count */
  const pendingLogins = count => direction === 'to-jellyfin' && count && Number.isSafeInteger(count) && count > 0
    ? count + ' · ' + tr('These Emby users need to sign in to MediaManager once before export or reset their passwords in Jellyfin.') : '';
  const labelsForSteps = (recovering ? ['Check backup', 'Review', 'Restore', 'Result']
    : ['Deployment', 'Folders', 'Review', 'Result']).map(label => tr(label));
  /** @type {Flow['submit']} */
  let submit = async () => { throw Error('configuration-changed'); };
  let reviewed = '', running = '', completed = '', checks = 0;
  /** @type {Values} */
  let deployment = {};
  /** @type {((problem?: string, updated?: Locations) => Page) | undefined} */
  let reopenFolders;
  /** @type {Review | undefined} */
  let failedImport;
  /** @type {Review | undefined} */
  let delivery;
  /** @type {MountReceipt | undefined} */
  let checkingMounts;
  /** @type {{ expected: string, page: Page, attempts:number, verified:string[] } | undefined} */
  let switching;
  /** @param {string} [message] @returns {Block|''} */
  const warning = message => message ? { kind: 'warning', text: message } : '';
  /** @param {number} current @param {string} title @param {(string|Block)[]} lines
   * @param {Field[]} [fields] @param {string} [next] @param {Flow['submit']} [action] @returns {Page} */
  function show(current, title, lines, fields, next, action) {
    if (action) submit = action;
    const copy = connectionCopy(...lines);
    if (copy.description.length > descriptionLimit) return { title: tr('Review on the server'), description: tr('Use the manual inventory for this large plan.') };
    return { title: tr(title), ...copy, progress: { labels: labelsForSteps, current: current > 0 ? current - 1 : current },
      ...next && { submitLabel: tr(next) },
      ...fields?.length && { schema: { version: 1, sections: [{ id: 'migrate', title: tr(title), fields }] } } };
  }
  // The host filters out the entire form when the user goes back, so
  // credentials and approval switches stay out of the navigation request.
  /** @param {Page} step @param {string} label @param {() => Page | Promise<Page>} back @returns {Page} */
  function navigable(step, label, back) {
    if (!step.submitLabel) return step;
    const proceed = submit;
    submit = async ({ navigation, ...values }, signal) => navigation === 'back' ? back() : proceed(values, signal);
    /** @type {Field[]} */
    const controls = [{ id: 'navigation', kind: 'select', label: tr('Action'), required: true, defaultValue: 'continue',
      options: [{ value: 'continue', label: step.submitLabel }, { value: 'back', label: tr(label) }] }];
    for (const field of step.schema?.sections[0]?.fields ?? []) {
      const { visibleWhen, ...rest } = field;
      controls.push({ ...rest, visibleWhen: { fieldId: 'navigation', equals: 'continue' },
        ...visibleWhen && { conditions: [...field.conditions ?? [], { effect: 'visible', operator: 'equal',
          fieldId: visibleWhen.fieldId, value: visibleWhen.equals }] } });
    }
    return { ...step, formButtons: true, schema: { version: 1, sections: [{ id: 'migrate', title: step.title, fields: controls }] } };
  }
  /** @param {string} id @param {string} label @param {string[]} values @returns {Field} */
  function select(id, label, values) {
    return { id, kind: 'select', label: tr(label), defaultValue: values[0], required: true,
      options: values.map(value => ({ value, label: tr(value) })) };
  }
  /** @param {string} id @param {string} label @returns {Field} */
  function toggle(id, label) { return { id, label: tr(label), kind: 'switch', defaultValue: false }; }
  // Only the server can offer a new attempt on the same verified import.
  // Older servers return just the failure and the destination folder.
  /** @param {any} data */
  function retryableSwitch(data) {
    return data.state === 'failed' && data.problem === 'startup' && direction?.startsWith('from-') &&
      typeof data.activation?.serverId === 'string' && !!data.activation.serverId && !!data.receipt?.output;
  }
  // The server adds storage to the existing receipt. Its activation can
  // have a new identity, but the import and its ordered roots cannot change.
  /** @param {any} receipt @param {MountReceipt} original */
  function verifyMountReceipt(receipt, original) {
    if (!receipt || receipt.output !== original.output || receipt.schema !== original.schema ||
        receipt.serverId !== original.serverId || receipt.restoredServerId !== original.restoredServerId) throw Error('response');
    if (receipt.ready === true && typeof receipt.storage === 'string' && receipt.storage &&
        receipt.mediaReview === undefined && receipt.mediaIssues === undefined) return;
    const paths = receipt.mediaReview;
    if (receipt.ready !== false || receipt.storage || !Array.isArray(paths) || paths.length !== original.mediaReview.length ||
        paths.some((path, index) => path !== original.mediaReview[index])) throw Error('response');
  }
  /** @param {AbortSignal} signal @param {string} [resume] */
  async function status(signal, resume) {
    let info;
    try { info = await send({ action: 'status', direction, ...resume && { resume } }, signal); }
    catch (error) {
      if (!running || signal.aborted || error instanceof Error && ['unauthorized', 'forbidden', 'address'].includes(error.message)) throw error;
      return { id: running, state: 'running' };
    }
    // The original request may still hold the server's migration lock.
    if (checkingMounts && info.problem === 'active' && !info.state && !info.id) return { id: running, state: 'running' };
    if (info.problem && !info.state) return { state: 'failed', problem: info.problem };
    if (info.state === 'idle') {
      if (running) return { state: 'failed', problem: 'changed' };
      return info;
    }
    if (!info.id || info.direction !== direction || running && info.id !== running) return { state: 'failed', problem: 'active' };
    if (checkingMounts && (info.state === 'done' || retryableSwitch(info))) {
      verifyMountReceipt(info.receipt, checkingMounts);
      checkingMounts = undefined;
    }
    running = info.id;
    return info;
  }
  /** @param {string} problem */
  function reason(problem) {
    if (problem === 'backup-missing') return tr('Backup not found. Check the file name and the server’s read permission.');
    if (problem === 'backup-newer') return tr('Update MediaManager before restoring this backup. Keep the ZIP unchanged.');
    if (problem === 'backup-engine') return tr('This backup format is unsupported. Use a compatible MediaManager version or choose another backup.');
    if (problem === 'backup-invalid') return tr('Cannot verify this backup. Check that the ZIP is complete or choose another MediaManager backup.');
    if (problem === 'backup-database')
      return tr('Choose a MediaManager backup that includes the database.');
    if (problem === 'backup-managed') return tr('Start the server with a managed data directory to enable recovery.') + ' · MEDIAMANAGER_DATA_DIR';
    if (problem === 'backup-key') return tr('Storage credentials need the original private key file on the server.') + ' · MEDIAMANAGER_RECOVERY_KEY';
    if (problem === 'receiver') return tr('Check the SSH receiver, destination, server ID and connection. Keep any existing files.');
    if (problem === 'receiver-destination') return tr('The SSH destination changed. Check the mounted drive and review the destination again.');
    if (problem === 'receiver-space') return tr('The SSH receiver needs more space. Keep the files already transferred, free up space on the destination drive and retry.');
    if (problem === 'receiver-generation') return tr('The source no longer matches the files on the SSH receiver. Keep those files and select an empty destination for a new transfer.');
    if (problem === 'recovery') return tr('Keep the SQLite recovery files together. Let Jellyfin recover the database and shut down cleanly before trying again.');
    if (problem === 'jellyfin-asset') return tr('No switch was made. Check the original image, subtitle or audio file and its mount. A VobSub subtitle needs both .idx and .sub files.');
    if (problem === 'emby-recovery') return tr('Keep the Emby databases and recovery files together. Open Emby, let it recover and shut it down cleanly before retrying.');
    if (problem === 'incompatible') return tr('The Jellyfin database structure or migration history is incompatible. Keep the original and check a copy with Jellyfin.');
    if (problem === 'startup') return tr('Switch failed. The previous server is still selected.');
    if (problem === 'active') return tr('Another migration is active. Check its result first.');
    if (problem === 'schema') return tr('Choose an unused PostgreSQL schema.');
    if (problem === 'stopped') return tr('Stop the other server and confirm before continuing.');
    if (problem === 'space') return tr('There is not enough space for another database copy. Use the space-saving option or choose a larger drive.');
    if (problem === 'storage-full') return tr('The server could not finish writing. Check free space and quotas on the destination and temporary drives. Keep the originals and any partial files for review.');
    if (problem === 'postgres-full') return tr('PostgreSQL ran out of disk space. Check its data and log volumes. Keep existing databases and check the new instance before retrying.');
    if (problem === 'metadata') return tr('The old artwork folder still has files. Keep it separate from the active folder until you have checked both.');
    if (problem === 'artwork') return tr('Check the metadata folder and its permissions. For Docker, mount the original folder where this server can read it.');
    if (problem === 'mounted-database') return tr('Keep the database and migration workspace on a local disk. Your media can stay on rclone.');
    if (problem === 'owner') return tr('Choose a unique administrator account and set a password.');
    if (problem === 'original-login' && direction !== 'from-emby') return tr('The imported server has no usable local administrator. Check its setup and account settings before switching.');
    if (problem === 'original-login') return tr('No administrator login can be carried over. Set a local password for an active Emby administrator and try again.');
    if (problem === 'no-owner') return tr('No active Emby administrator was found. Check administrator access in Emby before importing.');
    if (problem === 'password') return tr('Enter the same non-empty password twice.');
    if (problem === 'confirm') return tr('Check the migration details and confirm before continuing.');
    if (problem === 'exists' || problem === 'name' || problem === 'overlap') return tr('Choose an unused folder name outside the source.');
    if (problem === 'template' || problem === 'accounts') return tr('Provide a stopped Emby template with matching accounts.');
    if (problem === 'original-catalog') return tr('Select the original Emby data folder. Keep its databases unchanged.');
    if (problem === 'handoff-artwork') return tr('Mount the writable Emby artwork folder named metadata and try again.');
    if (problem === 'handoff') return tr('Use the same migration mode as before. Check the original database and metadata mounts.');
    if (problem === 'mounts') return tr('The folders are still empty or unavailable. Check the mounts and the service account permissions.');
    if (problem === 'previous-schema') return tr('Reconnect the previous MediaManager database on this server.') +
      '\nMEDIAMANAGER_MIGRATION_PREVIOUS_SCHEMA';
    if (problem === 'changed') return tr('The source or plan changed. Review it again.');
    if (problem === 'mapping-interrupted') return tr('The server did not confirm the folders. Check the connection and review the paths again.');
    if (problem === 'source') return tr('Choose one source under the workspace or set it on the server.');
    return tr('Check the server permissions, space and original files before retrying.');
  }
  // Keep paths and their diagnostics intact. Always reserve room for the
  // endpoint and any warnings that must accompany every page.
  /** @param {Block[]} rows @param {(string|Block)[]} fixed */
  function blockPages(rows, fixed) {
    const budget = descriptionLimit - connectionCopy(...fixed).description.length;
    /** @type {Block[]} */
    let group = [];
    const pages = [group];
    let remaining = budget;
    for (const row of rows) {
      const size = connectionCopy(row).description.length + 2;
      if (size > budget) throw Error('response');
      if (remaining < size || group.length + fixed.length >= 127) {
        group = [];
        pages.push(group);
        remaining = budget;
      }
      group.push(row);
      remaining -= size;
    }
    return pages;
  }
  // The writer may already be stopped. Page the received result locally,
  // retaining every instruction, path and login even after the listener exits.
  /** @param {string} title @param {string} stopped @param {boolean} restore
   * @param {string[]} details @param {Folder[]} folders @param {Block[]} [logins]
   * @param {(previous: () => Page) => Page} [finish] @returns {Page} */
  function resultPages(title, stopped, restore, details, folders, logins = [], finish) {
    const notices = [stopped, restore ? warning(tr('Restore the original path before scanning')) : ''].filter(Boolean);
    /** @param {number} index @param {number} count */
    const heading = (index, count) => tr('Result') + ' · ' + (index + 1) + ' / ' + count;
    const maxRows = folders.length * 4 + logins.length + details.reduce((count, text) => count + text.split('\n').length, 0);
    const fixed = [...notices, heading(maxRows, maxRows)];
    const limit = descriptionLimit - connectionCopy(...fixed).description.length - 2;
    /** @type {Block[]} */
    const rows = [];
    for (const text of details.filter(Boolean)) {
      // Keep each launch option together with its path, even if the whole
      // argument list cannot fit on one page.
      for (const part of text.split(/\n(?=--(?:data|config|cache|log)dir\n)/u))
        if (part.trim()) rows.push({ kind: 'text', text: part });
    }
    folders.forEach((folder, i) => rows.push(...folderBlocks(folder, i, mediaPath(folder), limit)));
    if (rows.some(row => connectionCopy(row).description.length > limit))
      return show(4, 'Review on the server', [...notices, warning(tr('Use the manual inventory for this large plan.'))]);
    const pages = blockPages(rows.concat(logins), fixed);
    /** @param {number} index @returns {Page} */
    function display(index) {
      const current = pages[index];
      if (!current) throw Error('invalid-setting');
      const last = index + 1 === pages.length;
      const content = [...notices, heading(index, pages.length), ...current];
      if (!finish && pages.length === 1) return show(4, title, content);
      const step = show(4, title, content, [], last ? finish ? 'Review' : 'First page' : 'Next page',
        async () => last && finish ? finish(() => display(index)) : display(last ? 0 : index + 1));
      return index ? navigable(step, 'Previous page', () => display(index - 1)) : step;
    }
    return display(0);
  }
  /** @param {string[]} notices @param {Block[]} rows @param {Flow['submit']} check @returns {Page} */
  function mountRepair(notices, rows, check) {
    const [prompt = '', ...notes] = notices.filter(Boolean);
    if (!prompt) throw Error('response');
    const pages = blockPages(rows, [prompt, ...notes]);
    const label = 'Recheck media folders';
    if (pages.length === 1) return show(4, 'Media folders', [prompt, ...rows, ...notes], [], label, check);
    /** @param {number} index @returns {Page} */
    function display(index) {
      const options = [
        ...index > 0 ? [{ value: 'previous', label: tr('Previous page') }] : [],
        ...index + 1 < pages.length ? [{ value: 'next', label: tr('Next page') }] : [],
        { value: 'recheck', label: tr(label) },
      ];
      /** @type {Field} */
      const field = { id: 'action', kind: 'select', required: true, label: tr('Action'), options };
      const current = pages[index];
      if (!current) throw Error('invalid-setting');
      const page = show(4, 'Media folders', [prompt, ...current, ...notes], [field], label, async (values, signal) => {
        if (values.action === 'previous' && index > 0) return display(index - 1);
        if (values.action === 'next' && index + 1 < pages.length) return display(index + 1);
        if (values.action !== 'recheck') throw Error('invalid-setting');
        return check({}, signal);
      });
      return { ...page, choiceButtons: true, ...index > 0 && { backChoice: 'previous' },
        choiceHints: options.map(option => option.value === 'recheck' ? { icon: 'check', primary: true } : { icon: 'folder' }) };
    }
    return display(0);
  }
  /** @param {any} data @param {string} [problem] @param {boolean} [awaitingConsent] @returns {Page} */
  function outcome(data, problem = '', awaitingConsent = false) {
    // Closing a rejected response must leave the server receipt available
    // for a fresh read. Only retire a result we were able to present.
    const result = resultPage(data, problem, awaitingConsent);
    if (running && data.id === running) {
      if (retryableSwitch(data)) completed = '';
      else if (data.state === 'done' && data.receipt && !data.resumable && (!data.activation || firstRun) ||
        data.state === 'failed') completed = running;
    }
    return result;
  }
  // Only a known failed, unpublished handoff can start a fresh review.
  // A committed import has its own mount repair and activation controls.
  /** @param {any} data @param {(string|Block)[]} lines */
  function failedHandoff(data, lines) {
    const reopen = reopenFolders;
    const id = running;
    if (!reopen || !id || data.id !== id || data.direction !== direction || data.activation ||
        data.resumable || data.receipt?.output || data.receipt?.handedOff)
      return show(4, 'Review on the server', lines);
    let retired = false;
    /** @type {Flow['submit']} */
    const retry = async (_, signal) => {
      let current;
      try {
        if (!retired) {
          if (id !== running) throw Error('configuration-changed');
          completed = '';
          const reply = await send({ action: 'acknowledge', id }, signal);
          // A previous acknowledgement may have reached the server even
          // when its response was lost. Require a separate idle read below.
          if (!reply || reply.problem !== 'changed' && (reply.state !== 'idle' || reply.problem)) throw Error('configuration-changed');
          retired = true;
          running = '';
          delivery = undefined;
          checks = 0;
        }
        current = await send({ action: 'status', direction }, signal);
      } catch (error) {
        // A thrown error retires the host flow. Retain the failed receipt
        // only for a lost response, never on a change of identity or access.
        if (signal.aborted || !(error instanceof SyntaxError || error instanceof TypeError ||
            error instanceof Error && error.message === 'request')) throw error;
        return show(4, 'Review on the server', [
          warning(tr('The connection was interrupted. Check what was saved before you continue.')), ...lines,
        ], [], 'Review folders again', retry);
      }
      if (current?.state !== 'idle' || current.problem) throw Error('configuration-changed');
      return reopen('', current);
    };
    return show(4, 'Review on the server', lines, [], 'Review folders again', retry);
  }
  /** @param {any} data @param {string} problem @param {boolean} awaitingConsent @returns {Page} */
  function resultPage(data, problem, awaitingConsent) {
    if (firstRun && ['resume', 'resume-denied'].includes(data.problem)) {
      return show(4, 'Resume setup', [
        data.problem === 'resume-denied' ? tr('This code is incorrect or has already been used.') : '',
        tr('A result is ready. Enter the code from setup-resume.json in the original instance folder. The code changes after use.'),
      ], [{ id: 'resume', kind: 'secret', label: tr('Resume code'), required: true }], 'Check result', async (values, signal) => {
        if (typeof values.resume !== 'string' || !values.resume.trim()) throw Error('invalid-setting');
        return outcome(await status(signal, values.resume.trim()));
      });
    }
    if (firstRun && data.problem === 'resume-manual') return show(4, 'Review on the server', [
      tr('Keep the imported folder. After a server restart, finish the storage mapping with instance:storage on the server.'),
    ]);
    if (data.state === 'running') {
      if (checkingMounts) return {
        ...show(4, 'Media folders', [tr('The database is imported. The media folders have not been confirmed yet.')],
          [], 'Check progress', async (_, signal) => poll(signal)),
        ...checks++ < 10 && { pollIntervalMs: 1500 },
      };
      const pollIntervalMs = checks++ < 10 ? 1500 : checks < 40 ? 5000 : 15000;
      return { ...show(recovering ? 3 : 4, recovering ? 'Restore' : 'Migration in progress',
        [tr('This page refreshes automatically while the server restarts. Closing it will not stop the migration.')],
        [], 'Check progress', async (_, signal) => poll(signal)), pollIntervalMs };
    }
    if (data.state === 'failed' && ['storage-full', 'postgres-full', 'receiver-space', 'receiver-generation', 'receiver-destination'].includes(data.problem)) {
      return show(4, 'Review on the server', [{ kind: 'warning', text: reason(data.problem) }]);
    }
    if (data.state === 'failed' && data.problem === 'jellyfin-asset') {
      return failedHandoff(data, [warning(reason(data.problem)), { kind: 'path', text: clean(data.receipt?.missingFile) }]);
    }
    if (data.state === 'failed' && data.problem === 'handoff-review' && data.receipt?.report) {
      return failedHandoff(data, [
        warning(tr('No switch was made. Restore missing files or resolve conflicting edits, then review again.')),
        { kind: 'path', label: tr('Exchange report'), text: clean(data.receipt.report) },
      ]);
    }
    const retry = retryableSwitch(data);
    if (data.state === 'failed' && data.receipt?.output && !retry) {
      return show(4, 'Review on the server', [data.problem === 'original-login' ? tr('The imported server has no usable local administrator. Check its setup and account settings before switching.') : reason(data.problem),
        tr('New folder') + '\n' + clean(data.receipt.output),
        data.receipt.report ? tr('Exchange report') + '\n' + clean(data.receipt.report) : '']);
    }
    if (data.state !== 'done' && !retry || !data.receipt) return show(4, 'Review on the server', [reason(data.problem)]);
    const result = data.receipt;
    const resumeHint = firstRun && data.resumable
      ? tr('To continue on another device within 30 minutes, open this setup again and enter the code from setup-resume.json on the original server.') : '';
    /** @type {Folder[]} */
    const folders = returning ? result.returnFolders ?? [] : [];
    if (!Array.isArray(folders)) throw Error('response');
    // A verified database can still refer to the old container's mounts.
    // Put the required mappings ahead of mounts that only need to stay online.
    const remount = folders.filter(folder => folder.returnAction === 'restore-original-path');
    const ordered = [...remount, ...folders.filter(folder => folder.returnAction !== 'restore-original-path')];
    const mounts = ordered.map(mediaPath).join('\n\n');
    const restorePaths = remount.length > 0;
    const emby = direction?.endsWith('-emby');
    let actions = emby ? exchangeReview(result, tr, direction === 'to-emby') : '';
    const verified = result.verified === true && result.ready !== false && !actions;
    const okay = verified && !restorePaths;
    if (delivery && (result.receiver !== delivery.receiver || result.serverId !== delivery.serverId ||
      result.output !== delivery.output || !!result.wholeInstance !== !!delivery.wholeInstance ||
      !!result.databaseOnly === !!delivery.wholeInstance)) throw Error('response');
    if (result.wholeInstance) {
      if (!okay || result.databaseOnly || result.wholeInstance !== true || direction !== 'to-jellyfin' ||
        !result.receiver || !result.serverId || typeof result.output !== 'string' || !result.output ||
        ![result.generation, result.streamSha256].every(digest => typeof digest === 'string' && /^[0-9a-f]{64}$/u.test(digest)) ||
        ![result.sent, result.reused].every(count => Number.isSafeInteger(count) && count >= 0)) throw Error('response');
      const separator = result.output.startsWith('/') ? '/' : '\\';
      const target = clean(result.output) + separator + 'instance';
      return show(4, 'Verification complete', [
        tr('Full Jellyfin installation') + '\nSSH · ' + clean(result.receiver) + '\n' + target,
        'ID · ' + clean(result.serverId), 'SHA-256 · ' + result.generation, 'SQLite · SHA-256 · ' + result.streamSha256,
        tr('Files sent') + ' · ' + result.sent + '\n' + tr('Verified files reused') + ' · ' + result.reused,
        pendingLogins(result.pendingLogins),
        tr('Stop MediaManager before starting Jellyfin. Keep media mounted at the original paths.'),
        ['data', 'config', 'cache', 'log'].map(dir => '--' + dir + 'dir\n' + target + separator + dir).join('\n'),
        tr('Test the new server alone. Check sign-in, playback, images and history before uninstalling. Keep any reused folder.'),
      ]);
    }
    if (result.databaseOnly) {
      // The receiver verified SQLite. Its media paths are still the ones
      // recorded in the source catalog and may need remounting.
      if (!verified || result.databaseOnly !== true || direction !== 'to-jellyfin' ||
        !result.receiver || !result.serverId || typeof result.output !== 'string' || !result.output ||
        typeof result.streamSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(result.streamSha256)) throw Error('response');
      const title = restorePaths ? 'Restore media paths' : 'Verification complete';
      const notice = tr('This transfers only the database. Restore matching configuration, metadata, plugin data and mounts before starting Jellyfin.');
      const details = ['SSH · ' + clean(result.receiver) + '\n' + clean(result.output),
        'ID · ' + clean(result.serverId), 'SHA-256 · ' + result.streamSha256,
        pendingLogins(result.pendingLogins),
        tr('Test the new server alone. Check sign-in, playback, images and history before uninstalling. Keep any reused folder.')];
      const lines = [notice, restorePaths ? warning(mounts) : '', ...details, restorePaths ? '' : mounts];
      if (connectionCopy(...lines).description.length > descriptionLimit)
        return resultPages(title, notice, restorePaths, details, ordered);
      return show(4, title, lines);
    }
    const target = data.activation;
    if (result.mediaReview !== undefined) {
      const folders = result.mediaReview;
      if (!direction?.startsWith('from-') || target || result.ready !== false ||
        !Array.isArray(folders) || !folders.length || folders.some(root => typeof root !== 'string' || !root.trim())) throw Error('response');
      const issues = result.mediaIssues;
      if (issues !== undefined && (!Array.isArray(issues) || issues.length > folders.length ||
        issues.some(row => !Number.isSafeInteger(row?.index) || row.index < 0 || row.index >= folders.length ||
          !['missing', 'empty', 'denied', 'other-platform', 'linked', 'network-review', 'unavailable', 'changed'].includes(row.status)) ||
        new Set(issues.map(row => row.index)).size !== issues.length)) throw Error('response');
      /** @type {Block[]} */
      const details = Array.isArray(issues) && issues.length ? issues.map(({ index, status }) => ({
        kind: status === 'changed' ? 'warning' : 'path',
        text: '• ' + clean(folders[index]) + '\n' + tr(status === 'changed' ? 'Folder changed. Reconnect the original mount.' : status),
      })) : folders.map(root => ({ kind: 'path', text: '• ' + clean(root) }));
      details.push({ kind: 'path', label: tr('New folder'), text: clean(result.output) });
      if (result.report) details.push({ kind: 'path', label: tr('Exchange report'), text: clean(result.report) });
      // The last approved paths still apply when an older server returns
      // only a problem code on the next attempt.
      const replaced = Array.isArray(issues) && issues.some(row => row.status === 'changed');
      return mountRepair([
        (!replaced && problem) || (Array.isArray(issues) && !issues.length
          ? tr('The folders are available. Check them again to finish connecting them.')
          : tr('The database is imported. Restore the mounts at these paths and check the folders again.')),
        actions, resumeHint,
      ], details, async (_, signal) => {
        if (checkingMounts) return poll(signal);
        const previous = completed;
        completed = '';
        checkingMounts = result;
        checks = 0;
        let checked;
        try { checked = await send({ action: 'recheck', id: running, confirm: true }, signal); }
        catch (error) {
          if (signal.aborted || error instanceof Error && ['forbidden', 'unauthorized', 'address'].includes(error.message)) throw error;
          // Keep the original receipt through subsequent status outages.
          // Closing this page must not retire an unconfirmed storage write.
          return poll(signal);
        }
        if (checked.problem === 'active') return poll(signal);
        if (checked.problem) {
          checkingMounts = undefined;
          completed = previous;
        }
        if (checked.problem === 'mounts') {
          const next = checked.mediaIssues === undefined ? data : { ...data, receipt: { ...result, mediaIssues: checked.mediaIssues } };
          return outcome(next, reason('mounts'));
        }
        if (checked.problem) return show(4, 'Review on the server', [reason(checked.problem), clean(result.output)]);
        if (checked.id !== running || checked.direction !== direction || checked.state !== 'done' ||
          checked.receipt?.ready !== true) throw Error('response');
        verifyMountReceipt(checked.receipt, result);
        checkingMounts = undefined;
        return outcome(checked);
      });
    }
    const notes = result.playbackNotes ?? 0;
    const followUps = direction === 'from-emby' && result.issues > 0 && result.loginReviews + notes === result.issues &&
      result.ready === true && target?.disabledAccounts === result.loginReviews;
    const newLogins = direction === 'to-emby' && result.loginReviews > 0;
    const loginOnly = newLogins && result.ready === true && result.issues === result.loginReviews && !restorePaths;
    /** @type {Block[]} */
    const logins = [];
    if (!firstRun && (followUps && result.loginReviews || newLogins && result.loginNames !== undefined)) {
      const names = newLogins ? result.loginNames : target.loginNames;
      if (!Array.isArray(names) || names.length !== result.loginReviews ||
        names.some(name => typeof name !== 'string' || !name.trim()) || new Set(names).size !== names.length) throw Error('response');
      const affected = names.map(name => '• ' + clean(name));
      if (affected.join('\n').length <= 2048) actions += '\n' + affected.join('\n');
      else for (const [i, name] of affected.entries()) {
        // Keep one account per block. A single unusually long Unicode name
        // may span blocks, each marked with the same account number.
        const label = tr('Account review required') + ' · ' + (i + 1) + ' / ' + affected.length;
        for (const [part, text] of (name.match(/.{1,2048}/gsu) ?? []).entries())
          logins.push({ kind: 'text', label, text: part ? '…' + text : text });
      }
    }
    const retryHint = retry ? reason('startup') + '\n' +
      tr('Check the port and mounts, then approve another switch. The imported database will be reused.') : '';
    const stopped = result.handedOff ? tr('MediaManager has stopped writing. Stop its service before starting the other server. Keep the original data and database.') : '';
    const receipt = [
      result.handedOff ? tr('New folder') + '\n' + clean(result.output) : '',
      result.handedOff ? tr('Metadata') + '\n' + clean(result.metadata) : '',
      result.handedOff && result.schema ? 'PostgreSQL · ' + clean(result.schema) : '',
      result.handedOff && result.managedSetup ? tr('To reinstall later, stop the other server. Start MediaManager once with this option and import the latest data folder.') +
        '\n--setup-after-handoff' : '',
      result.handedOff && result.reconnect && direction === 'to-emby' ? reason('previous-schema') + '\n' + clean(result.schema) : '',
      actions,
      retry ? '' : signIn(result.restoredServerId),
      pendingLogins(result.pendingLogins),
      !result.handedOff ? tr('New folder') + '\n' + clean(result.output) : '',
      result.serverId ? 'ID · ' + clean(result.serverId) : '',
      result.report ? tr('Exchange report') + '\n' + clean(result.report) + '\n' +
        tr('Conflicts') + ' · ' + clean(result.conflicts) + '\n' + tr('Issues') + ' · ' + clean(result.issues) : '',
      result.storage ? 'MEDIAMANAGER_STORAGE\n' + clean(result.storage) : '',
    ];
    const instructions = [
      target || !okay && !followUps && !loginOnly ? '' : returning ? (result.arguments ? result.arguments.map(clean).join('\n') : tr('Use the new folder as Emby program data.'))
        : 'MEDIAMANAGER_INSTANCE\n' + clean(result.output) + '\nMEDIAMANAGER_POSTGRES_SCHEMA\n' + clean(result.schema),
      !okay && !followUps && !loginOnly && (!mounts || actions) ? tr('Resolve all issues and mount original paths before scanning.') : '',
      tr('Test the new server alone. Check sign-in, playback, images and history before uninstalling. Keep any reused folder.'),
    ];
    const lines = [retryHint, stopped, restorePaths ? warning(mounts) : '', ...receipt, restorePaths ? '' : mounts, ...instructions];
    if (returning) {
      const title = loginOnly ? 'Account review required' : restorePaths && result.verified === true && !actions
        ? 'Restore media paths' : okay ? 'Verification complete' : 'Review on the server';
      if (logins.length || connectionCopy(...lines).description.length > descriptionLimit)
        return resultPages(title, stopped, restorePaths, [...receipt, ...instructions], ordered, logins);
      return show(4, title, lines);
    }
    if (!target || !okay && !followUps || !direction?.startsWith('from-')) {
      const title = okay ? 'Verification complete' : 'Review on the server';
      if (connectionCopy(...lines).description.length > descriptionLimit)
        return resultPages(title, stopped, false, [retryHint, ...receipt, ...instructions], []);
      return show(4, title, lines);
    }
    const keep = tr('Keep both instances. Before switching back, save changes made since the switch.');
    const identity = [clean(target.serverName) + ' · ' + clean(target.serverId),
      'HTTP · ' + clean(target.httpPort) + (target.httpsPort ? '  HTTPS · ' + clean(target.httpsPort) : '') +
        (target.baseUrl ? '\n' + clean(target.baseUrl) : '')];
    const previousSettings = [tr('Previous server settings') + '\n' + clean(target.previous),
      tr('To switch back, stop both servers. Use MEDIAMANAGER_TARGET with the previous settings only if the database and artwork still match. Changes are not merged.')];
    const details = [...identity, ...previousSettings];
    const change = { ...toggle('switchServer', 'Restart with the imported server and sign in again'),
      defaultValue: awaitingConsent };
    const network = { ...toggle('remote', 'I approve remote access as configured on the imported server.'),
      visibleWhen: { fieldId: 'switchServer', equals: true } };
    const heading = retry ? 'Review on the server' :
      followUps ? result.loginReviews ? 'Account review required' : 'Check playback details' : 'Verification complete';
    const playback = followUps && notes
      ? tr('You can switch now. Keep the original data and check playback settings and skip markers after signing in.') : '';
    /** @type {Field[]} */
    const choices = firstRun ? [{ id: 'decision', kind: 'select', label: tr('Action'), required: true, defaultValue: 'stay',
      options: [
        { value: 'switch', label: tr(target.remote ? 'Allow remote access and switch' : 'Switch and sign in') },
        { value: 'stay', label: tr('Keep the current server') },
      ] }] : [change, ...target.remote ? [network] : []];
    if (firstRun && target.remote) lines.unshift(tr('The imported server allows remote connections.'));
    const summary = firstRun ? [problem, retryHint, playback, clean(target.serverName), details[1] ?? '',
      target.remote ? tr('The imported server allows remote connections.') : '', actions, retry ? '' : signIn(result.restoredServerId)]
      : [problem, playback, keep, ...details, ...lines];
    const text = firstRun ? [resumeHint, ...details, ...lines].filter(line => line && !summary.includes(line)).join('\n\n') : '';
    const longReceipt = firstRun ? text.length > 8192 : connectionCopy(...summary).description.length > descriptionLimit;
    const allDetails = [problem, retryHint, playback, resumeHint, ...details, ...receipt, ...instructions];
    /** @param {(() => Page) | undefined} [previous] @returns {Page} */
    function decisionPage(previous) {
      const fields = firstRun && previous ? choices.map(field => ({ ...field, options: [
        ...field.options ?? [], { value: 'back', label: tr('Previous page') },
      ] })) : choices;
      const step = show(4, heading, firstRun || longReceipt ? [
        warning(problem), warning(retryHint), playback,
        { kind: retry ? 'identity' : 'success', label: clean(target.serverName), text: details[1] ?? '' },
        target.remote ? warning(tr('The imported server allows remote connections.')) : '', actions, retry ? '' : signIn(result.restoredServerId),
        warning(keep),
      ] : summary, fields,
        'Continue', async (values, signal) => {
          if (firstRun && previous && values.decision === 'back') return previous();
          if (firstRun && values.decision !== 'switch' && values.decision !== 'stay') throw Error('invalid-setting');
          if (firstRun ? values.decision === 'stay' : values.switchServer !== true) {
            await send({ action: 'acknowledge', id: running }, signal);
            completed = '';
            if (longReceipt || logins.length) return resultPages(heading, tr('The current server is unchanged.'), false,
              [...details, ...receipt, ...instructions, keep], [], logins);
            return show(4, heading, [tr('The current server is unchanged.'), ...lines]);
          }
          if (!firstRun && target.remote && values.remote !== true)
            return outcome(data, tr('Approve remote access to switch, or turn off the restart option to keep the current server.'), true);
          if (typeof target.serverId !== 'string' || !target.serverId) throw Error('response');
          let reply;
          // Even a cancelled request may have switched the endpoint. Do not
          // acknowledge the old job from dispose() using its credentials.
          completed = '';
          try {
            reply = await send({ action: 'activate', id: running, serverId: target.serverId,
              confirm: true, remote: target.remote === true && (firstRun || values.remote === true) }, signal);
          } catch (error) {
            if (signal.aborted || !probe ||
              error instanceof Error && ['forbidden', 'unauthorized'].includes(error.message)) throw error;
            // A restart may race the response. Probe the original address only.
            // A retry must never issue a second activation on its own.
          }
          if (reply?.problem === 'mounts')
            return outcome(data, tr('The folders are still empty or unavailable. Check the mounts and the service account permissions.'));
          if (reply && (reply.id !== running || reply.state !== 'switching')) return outcome(data, reason(reply.problem));
          // A probe may reach a different installation after a port or routing
          // change. Do not mix a credential prompt with an identity warning.
          // Keep the address and retry action in view on a phone. Preserve the
          // exact rollback file and instructions in the same disclosure as the
          // pre-switch review, including when a probe times out.
          serverName = undefined;
          const rollback = (firstRun || longReceipt) && probe ? previousSettings.join('\n\n') : '';
          const next = show(4, 'Switch requested', [tr('Reconnect after restart and check the server ID before using the library.'),
            probe ? '' : signIn(result.restoredServerId), actions, ...(rollback ? identity : details), keep]);
          if (!probe) return next;
          const progress = rollback ? { ...next, details: { label: tr('Server details'), text: rollback } } : next;
          switching = { expected: target.serverId, page: progress, attempts: 0,
            verified: [signIn(result.restoredServerId), actions, ...details, keep] };
          return reconnect(progress);
        });
      if (!firstRun || !step.schema) return previous ? navigable(step, 'Previous page', previous) : step;
      return { ...step, choiceButtons: true,
        ...previous && { backChoice: 'back' },
        choiceHints: [{ icon: 'server' }, { icon: 'history' }, ...previous ? [{ icon: /** @type {const} */ ('folder') }] : []],
        details: { label: tr('Server details'), text: longReceipt ? previousSettings.join('\n\n') : text } };
    }
    if ((longReceipt || logins.length) && !awaitingConsent)
      return resultPages(heading, longReceipt ? keep : actions, false,
        longReceipt ? allDetails : [problem, retryHint, playback], [], logins, decisionPage);
    return decisionPage();
  }
  // The host sends only the back choice. Keep submitted folder pages in
  // this flow, never credentials, approvals or values from other forms.
  /** @param {(string|Block)[]} notes @param {Field[]} fields @param {Flow['submit']} finish
   * @param {(() => Page) | undefined} back @param {boolean} [last] @param {Field[]} [confirm] @returns {Page} */
  function editFolders(notes, fields, finish, back, last = false, confirm = []) {
    const size = 24;
    const count = Math.max(1, Math.ceil(fields.length / size));
    /** @type {Record<string, string>} */
    const saved = {};
    for (const field of fields) {
      if (field.kind !== 'text' || typeof field.defaultValue !== 'string') throw Error('response');
      saved[field.id] = field.defaultValue;
    }
    /** @param {number} index @returns {Page} */
    function display(index) {
      const inputs = fields.slice(index * size, (index + 1) * size)
        .map(field => ({ ...field, defaultValue: saved[field.id] ?? field.defaultValue }));
      const final = index + 1 === count;
      const step = show(2, 'Media folders', count > 1 ? [pageNumber(index, count), ...notes] : notes,
        final ? [...inputs, ...confirm] : inputs, final ? 'Review' : 'Next page', async (values, signal) => {
          for (const { id } of inputs) {
            const value = values[id];
            if (typeof value !== 'string' || !value.trim()) throw Error('invalid-setting');
            saved[id] = value;
          }
          if (!final) return display(index + 1);
          return finish({ ...saved, ...Object.fromEntries(confirm.map(f => [f.id, values[f.id]])) }, signal);
        });
      if (index) return navigable(step, 'Previous page', () => display(index - 1));
      return back ? navigable(step, recovering ? 'Previous page' : 'Folders', back) : step;
    }
    return display(last ? count - 1 : 0);
  }
  /** @param {number} index @param {number} count @param {string} [title] */
  function pageNumber(index, count, title = 'Media folders') {
    return tr(title) + ' · ' + (index + 1) + ' / ' + count;
  }
  // Only the final review may expose confirmation fields. Walking the
  // inventory or returning to it never submits a plan or retains consent.
  /** @param {Block[]} rows @param {(() => Page) | undefined} back @param {string} backLabel
   * @param {(previous: () => Page) => Page} finish @param {boolean} [retry] @param {string} [title] @returns {Page} */
  function readInventory(rows, back, backLabel, finish, retry = false, title = 'Media folders') {
    const pages = blockPages(rows, [pageNumber(rows.length, rows.length, title)]);
    /** @param {number} index @returns {Page} */
    function display(index) {
      const final = index + 1 === pages.length;
      const current = pages[index];
      if (!current) throw Error('invalid-setting');
      const step = show(recovering ? 2 : 3, title, [pageNumber(index, pages.length, title), ...current], [],
        final ? 'Review' : 'Next page', async () => final ? finish(() => display(index)) : display(index + 1));
      if (index) return navigable(step, 'Previous page', () => display(index - 1));
      return back ? navigable(step, backLabel, back) : step;
    }
    return retry ? finish(() => display(pages.length - 1)) : display(0);
  }
  // Large path arrays can exceed the server's 65536-character request
  // envelope. Only a complete, newly reviewed plan can lead to approval.
  /** @param {string} id @param {string[]} paths @param {AbortSignal} signal */
  async function submitFolders(id, paths, signal) {
    let start = 0;
    /** @type {string|undefined} */
    let cursor;
    while (start < paths.length) {
      let end = start, length = 0;
      while (end < paths.length) {
        length += JSON.stringify(paths[end]).length + 1;
        if (length > 60000) break;
        end++;
      }
      if (start === end) throw Error('invalid-setting');
      const more = end < paths.length;
      let result;
      try {
        result = await send({ action: 'folders', id, paths: paths.slice(start, end),
          ...more && { more: true }, ...cursor && { cursor } }, signal);
      } catch (error) {
        if (signal.aborted || error instanceof Error && ['forbidden', 'unauthorized', 'address'].includes(error.message)) throw error;
        return { problem: 'mapping-interrupted' };
      }
      if (result.problem) return result;
      if (!more) {
        if (result.cursor !== undefined) throw Error('response');
        return result;
      }
      if (result.id !== id || result.accepted !== end || typeof result.cursor !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(result.cursor) || result.cursor === cursor || result.plan || result.backup)
        throw Error('response');
      cursor = result.cursor;
      start = end;
    }
    throw Error('invalid-setting');
  }
  /** @param {ReturnType<typeof migrationRoute>} route @param {string} id @param {Review} plan @param {string} [problem]
   * @param {string[]} [draft] @param {boolean} [last] @returns {Page} */
  function mapFolders(route, id, plan, problem = '', draft, last = false) {
    reviewed = id;
    const folders = plan.storage?.folders ?? [];
    if (!route.inbound || !folders.length || !draft && !problem && !route.reviewPaths && plan.storage?.ready &&
        folders.every(f => f.root === f.identityRoot && !f.rcloneMount && f.status === 'readable')) return review(route, id, plan);
    if (folders.some(f => clean(f.root) !== f.root || clean(f.identityRoot) !== f.identityRoot))
      return show(2, 'Review on the server', [tr('Use the manual inventory for this large plan.')]);
    return editFolders([warning(problem),
      tr('Enter the folders visible to the destination service. Media stays in place. The saved connections will be read-only.'),
      tr('Do not start a scan until all missing mounts are restored.')],
    folders.map((f, index) => ({ id: 'folder' + index, kind: 'text',
      label: f.identityRoot.length > 220 ? tr('Server folder') + ' ' + (index + 1) : f.identityRoot,
      description: [f.identityRoot.length > 220 && f.identityRoot, tr(f.status),
        f.rcloneMount && 'rclone · ' + clean(f.rcloneMount)].filter(Boolean).join(' · '),
      defaultValue: draft?.[index] ?? f.root, required: true })), async (values, signal) => {
      const paths = folders.map((_, i) => String(values['folder' + i] ?? ''));
      const data = await submitFolders(id, paths, signal);
      if (data.problem === 'changed') return reopenFolders?.(reason(data.problem)) ?? show(2, 'Review on the server', [reason(data.problem)]);
      if (data.problem) return mapFolders(route, id, plan, reason(data.problem), paths);
      const updated = data.plan?.storage?.folders;
      if (!data.id || data.plan?.direction !== direction || !Array.isArray(updated) || updated.length !== folders.length ||
          folders.some((f, i) => updated[i]?.identityRoot !== f.identityRoot)) throw Error('response');
      if (!data.plan.storage?.ready && folders.some((f, i) => paths[i] !== f.root))
        return mapFolders(route, data.id, data.plan, tr('Resolve all issues and mount original paths before scanning.'));
      return review(route, data.id, data.plan);
    }, reopenFolders, last);
  }
  /** @param {ReturnType<typeof migrationRoute>} route @param {string} id @param {Review} plan
   * @param {string} [problem] @param {Values} [prior] @param {{ account:Account, back:()=>Page }} [choice] @returns {Page} */
  function review(route, id, plan, problem = '', prior = {}, choice) {
    reviewed = id;
    const { embyAccounts, managerAccounts: users, storage } = plan;
    if (firstRun && (plan.originalLogins !== true || embyAccounts.length || users.length)) throw Error('response');
    if (plan.restoredServerId && (direction !== 'from-emby' || embyAccounts.length || users.length)) throw Error('response');
    const admins = embyAccounts.filter(a => a.administrator === true);
    const accounts = direction !== 'from-emby' ? embyAccounts :
      admins.length ? admins : embyAccounts.filter(a => a.administrator === undefined);
    if (embyAccounts.length && !accounts.length) return show(3, 'Review on the server', [reason('no-owner')]);
    const fixedOwner = choice?.account ?? (direction === 'from-emby' && admins.length === 1 ? admins[0] : undefined);
    const findOwner = direction === 'from-emby' && accounts.length > 1 &&
      (accounts.length > 64 || accounts.reduce((size, account) => size + account.name.length + 3, 0) > 2048);
    if (direction === 'from-emby' && new Set(accounts.map(a => a.id)).size !== accounts.length) throw Error('response');
    if (users.length && (direction !== 'to-emby' || users.length > accounts.length)) throw Error('response');
    const pagedAccounts = users.length > 12 || users.length > 0 && accounts.length > 64;
    /** @type {Record<string, string>} */
    let mapped = {};
    /** @type {Field[]} */
    const fields = [];
    // The host normally defaults a select to its first option. An arbitrary
    // account must never acquire administrator rights or another user's data.
    /** @param {string} key @param {string} title @param {Account} [match] @param {string} [hint] @returns {Field} */
    function person(key, title, match, hint) {
      const selected = accounts.find(a => a.id === prior[key]) ?? match;
      const ordered = hint ? [...accounts.filter(a => a.name === hint), ...accounts.filter(a => a.name !== hint)] : accounts;
      return { kind: 'select', id: key, label: title, required: true,
        ...selected && { defaultValue: selected.id },
        options: [...selected ? [] : [{ value: 'choose', label: tr('Choose an Emby account'), disabled: true }],
          ...ordered.map(a => ({ label: clean(a.name) + ' · ' + clean(a.id), value: a.id }))] };
    }
    const preserved = admins.filter(a => a.canKeepPassword === true);
    const current = direction === 'from-emby' ? admins.find(a => a.id === plan.currentOwner && (!choice || choice.account === a)) : undefined;
    const original = choice ? preserved.filter(a => a === choice.account) : preserved;
    const roles = tr('These Emby administrators keep their roles. A new password applies only to the selected account.');
    if (direction === 'from-emby' && accounts.length && (!findOwner || choice)) {
      const chooseLogin = current || original.length > 0;
      if (chooseLogin) {
        const selected = typeof prior.ownerLogin === 'string' ? prior.ownerLogin :
          admins.length === 1 ? original[0]?.id ?? 'current' : undefined;
        fields.push({ id: 'ownerLogin', kind: 'select', label: tr('Administrator login'), required: true,
          ...selected && { defaultValue: selected },
          options: [...selected ? [] : [{ value: 'choose', label: tr('Choose an Emby account'), disabled: true }],
            ...current ? [{ value: 'current', label: clean(current.name) + ' · ' + tr('Keep my MediaManager administrator login') }] : [],
            ...original.map(a => ({ value: a.id, label: clean(a.name) + ' · ' + tr('Use the original Emby password') })),
            { value: 'new', label: (fixedOwner ? clean(fixedOwner.name) + ' · ' : '') + tr('Set a new administrator password') }] });
      }
      const visibleWhen = chooseLogin ? { fieldId: 'ownerLogin', equals: 'new' } : undefined;
      if (!fixedOwner) fields.push({ ...person('owner', tr('Administrator'), current), visibleWhen });
      fields.push({ id: 'password', label: tr('New password'), kind: 'secret', autocomplete: 'new-password', required: true, visibleWhen },
        { id: 'repeat', label: tr('Repeat new password'), kind: 'secret', autocomplete: 'new-password', confirmSecret: 'password', required: true, visibleWhen });
    }
    if (!pagedAccounts) users.forEach((user, i) => {
      const match = accounts.find(a => a.id === user.id && a.name === user.name);
      fields.push(person('user' + i, clean(user.name) + ' · ' + clean(user.id) + ' → Emby', match, user.name));
    });
    const reused = plan.metadataMode === 'reuse';
    const remote = plan.receiver;
    const empty = (route.inbound || reused && returning) && storage?.folders.some(folder =>
      folder.status === 'empty' && (folder.ready ?? storage.ready));
    if (plan.wholeInstance) fields.push(toggle('transferInstance',
      'I approve sending accounts, configuration, artwork, cache, logs, plugins and private databases to this SSH receiver.'));
    else if (remote) fields.push(toggle('transfer', 'I approve sending the private database to this SSH receiver.'));
    if (reused) fields.push(toggle('exclusive', 'I will keep this folder and allow only one server to write to it.'));
    if (empty) fields.push(toggle('allowEmpty', 'I checked the mounts. The folders marked empty should be empty.'));
    fields.push(toggle('confirm', reused && returning ? 'Stop MediaManager and hand over this folder.' :
      'I approve a brief outage and writing to the new destination.'));
    const locations = storage?.folders ?? [];
    /** @param {Folder} folder */
    const folderText = folder => plan.wholeInstance ? 'Jellyfin · ' + clean(folder.identityRoot) : mediaPath(folder);
    const folders = locations.map(folderText);
    const copies = plan.estimatedCopyBytes;
    if (copies !== undefined && (!route.inbound || typeof copies !== 'string' || !/^\d{1,24}$/u.test(copies) ||
      typeof plan.copySpaceWarning !== 'boolean')) throw Error('response');
    const copyEstimate = copies === undefined ? '' : [
      reused && copies === '0' ? tr('No extra copy of the original database or artwork is needed.')
        : tr('Estimated database and metadata copies') + ' · ' + capacity(copies),
      direction === 'from-emby' && !reused && tr('Includes the Emby databases and metadata kept for return, plus a working copy of the metadata.'),
      reused && tr('Keep the original data folder and database. Both servers use the same artwork, one at a time.'),
      tr('Allow extra space for PostgreSQL, temporary files and other server data.'),
    ].filter(Boolean).join('\n');
    const copyWarning = plan.copySpaceWarning === true
      ? tr('The copies may fill this drive. Check copy-on-write support or choose a larger drive.') : '';
    for (const bytes of [plan.retainedPostgresBytes, plan.retainedEmbyBytes])
      if (bytes !== undefined && (typeof bytes !== 'string' || !/^\d{1,24}$/u.test(bytes))) throw Error('response');
    /** @param {string} label @param {DatabaseUsage | undefined} usage */
    const databases = (label, usage) => {
      if (usage === undefined) return '';
      if (!usage || !Number.isSafeInteger(usage.count) || usage.count < 1 ||
          typeof usage.bytes !== 'string' || !/^\d{1,24}$/u.test(usage.bytes)) throw Error('response');
      return tr(label) + ' (' + usage.count + ') · ' + capacity(usage.bytes);
    };
    const retained = [
      plan.retainedPostgresBytes && ('PostgreSQL · ' + capacity(plan.retainedPostgresBytes)),
      plan.retainedEmbyBytes && ('Emby SQLite · ' + capacity(plan.retainedEmbyBytes)),
      databases('Earlier PostgreSQL catalogs', plan.earlierPostgres),
      databases('PostgreSQL setup databases', plan.setupPostgres),
    ].filter(Boolean);
    const retainedDetails = retained.length ? [
      tr('Already on disk') + '\n' + retained.join('\n'),
      route.inbound && plan.retainedPostgresBytes && tr('Keep the previous PostgreSQL database. Reinstalling creates a new schema alongside it.'),
    ].filter(Boolean).join('\n') : '';
    const temporary = reused && direction?.endsWith('-emby') ? tr('Conversion also uses a temporary SQLite database.') : '';
    const database = plan.databaseBytes ? ['SQLite', capacity(plan.databaseBytes),
      plan.databaseMode === 'reserved-source' || plan.databaseMode === 'retained-source' ? tr('Read in place') :
        plan.databaseMode === 'independent-copy' ? tr('Independent copy') : '']
      .filter(Boolean).join(' · ') : '';
    const artwork = plan.metadata || plan.metadataOutput ? [
      [tr('Metadata'), plan.metadataBytes && capacity(plan.metadataBytes)].filter(Boolean).join(' · '),
      tr(reused ? 'Reuse the original metadata folder'
        : plan.metadataMode === 'convert' ? 'Convert references and preserve original files' : 'Independent copy'),
    ].join('\n') : '';
    const formats = Object.entries(plan.metadataFormats ?? {});
    if (plan.metadataFormats !== undefined && (formats.length > 32 ||
      formats.some(([key, count]) => !/^(?:[A-Z]{2,12}|other)$/u.test(key) || !Number.isSafeInteger(count) || count < 1) ||
      formats.reduce((total, [, count]) => total + count, 0) !== plan.metadataFiles)) throw Error('response');
    const byFormat = formats.sort(([, a], [, b]) => b - a)
      .map(([key, count]) => (key === 'other' ? tr('Other files') : key) + ' × ' + count);
    const artworkLines = [artwork, clean(plan.metadata), !reused && plan.metadataOutput && '→ ' + clean(plan.metadataOutput),
      plan.metadataFiles !== undefined && tr('Metadata files') + ' · ' + plan.metadataFiles,
      byFormat.length && tr('File extensions') + '\n' + byFormat.join(' · ')].filter(line => typeof line === 'string' && line);
    const artworkDetails = artworkLines.join('\n');
    /** @type {Block} */
    const destination = { kind: 'path', label: remote ? 'SSH · ' + clean(remote) : tr('New folder'), text: clean(plan.output) };
    /** @type {Block} */
    const available = { kind: 'fact', label: tr('Available space'), text: capacity(plan.availableBytes) };
    const { notice, inventory: pathsToKeep, rows: storageRows } = protection(plan.preservation, copies);
    const issues = [warning(problem), warning(copyWarning), warning(notice)];
    const mounts = !plan.wholeInstance && storage && !storage.ready
      ? warning(tr('Resolve all issues and mount original paths before scanning.')) : '';
    /** @type {Block|''} */
    const folderList = folders.length ? { kind: 'path', label: tr('Media folders'), text: folders.join('\n') } : '';
    /** @type {Block|''} */
    const count = folders.length ? { kind: 'fact', label: tr('Media folders'), text: String(folders.length) } : '';
    const alerts = locations.filter(folder => folder.status !== 'readable').map(folder => warning(mediaPath(folder)));
    /** @type {Block|''} */
    const sourcePath = plan.source ? { kind: 'path', label: tr('Source'), text: clean(plan.source) + '\nID · ' + clean(plan.serverId) } : '';
    /** @type {Block|''} */
    const templatePath = plan.template ? { kind: 'path', label: 'Emby', text: clean(plan.template) } : '';
    /** @type {Block|''} */
    const inventory = pathsToKeep ? { kind: 'path', label: tr('Storage on this server'), text: pathsToKeep } : '';
    /** @type {(string|Block)[]} */
    const details = [
      ...issues, sourcePath, templatePath,
      warning(pendingLogins(plan.pendingLogins)),
      plan.wholeInstance ? { kind: 'note', label: tr('Full Jellyfin installation'),
        text: tr('Media stays on its mounts. Only files from the same transfer can be reused.') }
        : remote ? warning(tr('This transfers only the database. Restore matching configuration, metadata, plugin data and mounts before starting Jellyfin.')) : '',
      plan.resuming ? tr('The receiver will check the existing files before resuming.') : '',
      destination, available, retainedDetails, database, artworkDetails, temporary,
      inventory,
      !firstRun && copyEstimate ? { kind: 'note', text: copyEstimate } : '',
      route.inbound && (firstRun || !copyEstimate) ? tr('PostgreSQL needs additional space for the imported data, indexes and logs.') : '',
      folderList, mounts,
      pagedAccounts ? { kind: 'fact', label: tr('Account settings'), text: String(users.length) } : '',
      signIn(plan.restoredServerId),
      choice ? { kind: 'fact', label: tr('Administrator'), text: clean(choice.account.name) + ' · ' + clean(choice.account.id) }
        : fixedOwner && !current && !original.length ? tr('Administrator') + ' · ' + clean(fixedOwner.name) : '',
      direction === 'from-emby' && admins.length > 1 && preserved.length
        ? roles + '\n' + (findOwner ? String(preserved.length) : preserved.map(a => '• ' + clean(a.name)).join('\n')) : '',
      route.reviewPaths ? tr('Check paths as the target service account. Remount rclone before scanning.') : '',
      reused && returning ? tr('Allow space for the new database and temporary files. Keep the existing database until you verify the result.') +
        '\n' + tr('After handover, only this result will be available. Keep the metadata mounted at the same path.')
        : tr('MediaManager will be offline during conversion. Progress refreshes automatically.'),
    ];
    /** @type {Block} */
    const firstSource = { kind: 'path', label: tr('Source') + ' · ' + product, text: clean(plan.source) };
    const firstArtwork = [artwork, reused && clean(plan.metadata)].filter(Boolean).join('\n');
    /** @type {(string|Block)[]} */
    const summary = firstRun ? [
      ...issues,
      firstSource,
      destination, available,
      count, mounts, ...alerts,
      retainedDetails, database, firstArtwork,
      copyEstimate ? { kind: 'note', text: copyEstimate } : '', temporary,
      signIn(plan.restoredServerId),
    ] : details;
    const unavailable = reused && returning && storage && !storage.ready;
    const paged = folderList && (connectionCopy(...summary).description.length > descriptionLimit ||
      connectionCopy(...details).description.length > 8192 || summary.filter(Boolean).length > 127);
    /** @param {(string|Block)[]} lines */
    const compact = lines => paged ? lines.filter(line => typeof line === 'string' || !alerts.includes(line))
      .map(line => line === folderList ? count : line) : lines;
    const pageStorage = connectionCopy(...compact(summary)).description.length > descriptionLimit ||
      connectionCopy(...compact(details)).description.length > 8192;
    // Preserve the destination, warnings, costs and explicit choices on
    // the approval page even when the path inventory must be read first.
    /** @param {(string|Block)[]} lines */
    const approval = lines => !pageStorage ? compact(lines) : compact(lines).filter(line => line && line !== inventory && line !== templatePath)
      .map(line => line === firstSource || line === sourcePath ? product + ' · ID · ' + clean(plan.serverId)
        : line === artworkDetails || line === firstArtwork ? artwork : line);
    const back = route.inbound && locations.length ? () => mapFolders(route, id, plan, '', [], !!paged) : reopenFolders;
    const backLabel = route.inbound && locations.length ? 'Media folders' : 'Folders';
    // Keep only account choices across validation errors. The next review
    // always asks for fresh passwords and fresh approval.
    /** @param {string} message @param {Values} values */
    const retryReview = (message, values) => review(route, id, plan, message,
      Object.fromEntries(Object.entries(values).filter(([key]) => /^(?:owner|ownerLogin|user\d+)$/u.test(key))), choice);
    /** @type {Flow['submit']} */
    const execute = async (submitted, signal) => {
      const values = pagedAccounts ? { ...submitted, ...mapped } : submitted;
      if (remote && (plan.wholeInstance ? values.transferInstance : values.transfer) !== true)
        return retryReview(tr('Confirm the SSH destination before sending any data.'), values);
      if (!values.confirm || reused && !values.exclusive || empty && !values.allowEmpty)
        return retryReview(reason('confirm'), values);
      const retain = current && values.ownerLogin === 'current';
      const existing = direction === 'from-emby' && original.find(a => a.id === values.ownerLogin);
      if (direction === 'from-emby' && accounts.length && !retain && !existing) {
        if ((current || original.length) && values.ownerLogin !== 'new') throw Error('invalid-setting');
        if (typeof values.password !== 'string' || !values.password.trim())
          return retryReview(reason('password'), values);
        if (values.password !== values.repeat) return retryReview(tr('Passwords do not match.'), values);
      }
      const pairs = users.map((user, i) => {
        const selected = values['user' + i];
        if (typeof selected !== 'string') throw Error('invalid-setting');
        return [user.id, selected];
      });
      if (new Set(pairs.map(pair => pair[1])).size !== pairs.length)
        return retryReview(tr('Choose a different Emby account for each person.'), values);
      let accountCursor;
      if (pairs.length > 512) {
        const batch = await uploadEmbyAccounts(id, pairs, signal, send);
        if (batch.problem !== undefined) {
          if (batch.problem === 'changed' && reopenFolders) return reopenFolders(reason('changed'));
          return retryReview(batch.problem === 'interrupted'
            ? tr('The server did not confirm the accounts. Check the connection and try again.')
            : reason(batch.problem), values);
        }
        accountCursor = batch.cursor;
      }
      running = id;
      failedImport = route.inbound ? plan : undefined;
      delivery = remote ? plan : undefined;
      reviewed = '';
      try {
        const started = await send({ action: 'execute', id, confirm: true, maintenance: true, exclusive: reused,
          ...plan.wholeInstance ? { transferInstance: true } : remote && { transfer: true },
          ...empty && { allowEmpty: true },
          ...retain ? { keepOwner: true, owner: current.id } : existing ? { useEmbyLogin: true, owner: existing.id } :
            direction === 'from-emby' && accounts.length > 0 && {
              owner: fixedOwner?.id ?? values.owner, password: values.password, repeat: values.repeat },
          ...accountCursor ? { accountCursor } : !firstRun && { users: Object.fromEntries(pairs) } }, signal);
        if (started.problem && !started.state && !started.id) {
          running = '';
          delivery = undefined;
          reviewed = id;
          if (['owner', 'password', 'accounts'].includes(started.problem))
            return retryReview(reason(started.problem), { ...values, ownerLogin: 'new' });
          if (reopenFolders && ['changed', 'exists', 'space', 'storage-full', 'postgres-full', 'mounts', 'artwork', 'recovery', 'emby-recovery', 'original-catalog',
            'handoff-artwork', 'receiver', 'receiver-space', 'receiver-generation', 'receiver-destination'].includes(started.problem))
            return reopenFolders(reason(started.problem));
        }
        if (started.problem) return outcome(started);
        if (started.id !== id || started.direction !== direction) throw Error('response');
        return outcome(started);
      } catch (error) {
        if (signal.aborted || error instanceof Error && ['forbidden', 'unauthorized'].includes(error.message)) throw error;
        return outcome(await status(signal));
      }
    };
    /** @param {(() => Page) | undefined} previous @returns {Page} */
    function confirmReview(previous) {
      if (unavailable) return show(3, 'Review on the server', [reason('mounts'), ...paged ? [count] : folders]);
      const step = show(3, 'Review migration', approval(summary), fields, fresh ? 'Create server' : 'Start migration', execute);
      const decision = previous ? navigable(step, paged || pageStorage || pagedAccounts || choice ? 'Previous page' : backLabel, previous) : step;
      if (!firstRun || !decision.schema) return decision;
      const text = connectionCopy(...approval(details)).description;
      if (text.length > 8192) return show(3, 'Review on the server', [tr('Use the manual inventory for this large plan.')]);
      return { ...decision, details: { label: tr('Server details'), text } };
    }
    /** @param {(() => Page) | undefined} previous @returns {Page} */
    function matchAccounts(previous) {
      /** @type {Parameters<typeof chooseEmbyAccount>[0]['display']} */
      const display = (title, lines, inputs, next, proceed, goBack) => {
        const step = show(3, title, lines, inputs, next, async values => proceed(values));
        return goBack ? navigable(step, 'Previous page', goBack) : step;
      };
      if (findOwner) return chooseEmbyAccount({ accounts, tr, display, back: previous,
        note: [tr('Administrator'), preserved.length ? roles : ''].filter(Boolean).join('\n'),
        label(account) {
          return [clean(account.name), clean(account.id),
            account === current && tr('Keep my MediaManager administrator login'),
            preserved.includes(account) && tr('Use the original Emby password')].filter(Boolean).join(' · ');
        },
        choose: (account, back) => review(route, id, plan, '', {}, { account, back }) });
      if (!pagedAccounts) return confirmReview(previous);
      return reviewEmbyAccounts({ users, accounts, prior, retry: !!problem, note: signIn(plan.restoredServerId), clean, tr, display,
        back: previous, finish(goBack, selections) {
          mapped = selections;
          return confirmReview(goBack);
        } });
    }
    /** @param {(() => Page) | undefined} previous @returns {Page} */
    function reviewStorage(previous) {
      const finish = choice ? confirmReview : matchAccounts;
      if (!pageStorage || findOwner && !choice) return finish(previous);
      /** @type {Block[]} */
      const rows = [...sourcePath ? [sourcePath] : [], ...templatePath ? [templatePath] : [], destination];
      for (const text of artworkLines) if (typeof text === 'string' && text !== artwork)
        rows.push({ kind: 'path', label: tr('Metadata'), text });
      rows.push(...storageRows);
      return readInventory(rows, previous, paged || choice ? 'Previous page' : backLabel, finish, !!problem, 'Storage on this server');
    }
    if (choice) return reviewStorage(choice.back);
    if (!paged) return reviewStorage(back);
    return readInventory(locations.flatMap((folder, i) => folderBlocks(folder, i, folderText(folder))),
      back, backLabel, reviewStorage, !!problem);
  }
  /** @param {ReturnType<typeof migrationRoute>} route
   * @param {Locations} settings
   * @param {string[]} tips @param {string} [problem] @param {Values} [prior] @returns {Page} */
  function paths(route, settings, tips, problem = '', prior = {}) {
    /** @type {Field[]} */
    const fields = [];
    const receiver = direction === 'to-jellyfin' && route.remote && settings.receiver;
    const instance = direction === 'to-jellyfin' && route.remote && settings.instanceReceiver;
    if (instance) fields.push({ id: 'delivery', kind: 'select', label: tr('Destination'), required: true,
      defaultValue: prior.delivery === 'instance' || receiver && prior.delivery === 'database' ? prior.delivery : 'local',
      options: [{ value: 'local', label: tr('local') },
        ...receiver ? [{ value: 'database', label: tr('Build the database on the SSH receiver') + ' · ' + clean(receiver) }] : [],
        { value: 'instance', label: tr('Full Jellyfin installation') + ' · SSH · ' + clean(instance) }] });
    else if (receiver) fields.push({ ...toggle('receiver', 'Build the database on the SSH receiver'),
      description: 'SSH · ' + clean(receiver) + '\n' +
        tr('This transfers only the database. Restore matching configuration, metadata, plugin data and mounts before starting Jellyfin.'),
      defaultValue: prior.receiver === true });
    const template = direction === 'to-emby' && settings.template === true;
    const original = template && settings.originalCatalog === true;
    const handoff = settings.canHandoff === true && !route.remote && !fresh && !route.account;
    if (original && !handoff) return show(2, 'Review on the server', [reason('handoff')]);
    const chooseTemplate = template && !settings.templatePath;
    const pathField = chooseTemplate ? 'templateFolder' : 'source';
    const sources = route.inbound || chooseTemplate ? settings.installations ?? [] : [];
    if (!Array.isArray(sources) || sources.length > 32 || sources.some(s =>
      typeof s !== 'string' || !s.trim() || clean(s) !== s || ['choose', 'manual'].includes(s))) throw Error('response');
    if (sources.length) {
      const selected = typeof prior.installation === 'string'
        ? prior.installation === 'manual' || sources.includes(prior.installation) ? prior.installation : undefined
        : prior[pathField] ? 'manual' : sources.length === 1 ? sources[0] : undefined;
      fields.push({ id: 'installation', kind: 'select', label: tr(chooseTemplate ? 'Emby program data folder' : 'Source'), required: true,
        ...selected && { defaultValue: selected },
        options: [...selected ? [] : [{ value: 'choose', label: tr('Choose an installation'), disabled: true }],
          ...sources.map(path => ({ value: path, label: path })),
          { value: 'manual', label: tr('Another folder in the workspace') }] },
      { id: pathField, label: tr('Path'), kind: 'text', required: true, defaultValue: String(prior[pathField] ?? ''),
        visibleWhen: { fieldId: 'installation', equals: 'manual' } });
    } else if (chooseTemplate) {
      fields.push({ id: pathField, label: tr('Emby program data folder'), kind: 'text', required: true,
        defaultValue: String(prior[pathField] ?? ''), description: tr('Another folder in the workspace') });
    } else if (route.inbound) {
      fields.push({ id: 'source', label: tr('Source folder in the workspace (optional)'), kind: 'text',
        defaultValue: String(prior.source ?? ''), description: tr('Leave blank to detect an installation on this server.') });
    }
    const mapArtwork = route.inbound && settings.canMapMetadata === true;
    if (mapArtwork) {
      fields.push({ ...toggle('separateMetadata', 'My metadata is in a separate folder'), defaultValue: prior.separateMetadata === true });
      fields.push({ id: 'metadataFolder', label: tr('Metadata folder in the workspace'), kind: 'text', required: true,
        defaultValue: String(prior.metadataFolder ?? ''), visibleWhen: { fieldId: 'separateMetadata', equals: true },
        description: tr('Enter the folder with the original artwork, relative to the workspace. For Docker, use the mounted folder visible to this server.') });
    }
    const suggested = settings.suggestedName;
    if (suggested !== undefined && (typeof suggested !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(suggested))) throw Error('response');
    fields.push({ id: 'name', kind: 'text', label: tr('New folder'), required: true,
      ...instance ? { visibleWhen: { fieldId: 'delivery', equals: 'local' } }
        : receiver && { visibleWhen: { fieldId: 'receiver', equals: false } },
      defaultValue: String(prior.name ?? suggested ?? route.targetName + '-new') });
    if (fresh) fields.push({ id: 'port', kind: 'text', label: 'HTTP', required: true, defaultValue: String(prior.port ?? '8096') });
    if (route.canCompact) fields.push({ ...toggle('compact', 'Save space by reading the original database in place'),
      description: tr('Use a stopped local database. PostgreSQL still needs space. Your media can stay mounted.'),
      defaultValue: prior.compact === undefined ? handoff || route.canReuse : prior.compact === true });
    if (!original && (handoff || route.inbound && route.canReuse)) fields.push({ ...toggle('reuse', 'Reuse the original metadata folder'),
      description: handoff ? tr('Keep the original data folder and database. Both servers use the same artwork, one at a time.')
        : tr('Changes to this folder also affect the old server. To keep a separate rollback copy, leave this off.'),
      defaultValue: prior.reuse === undefined ? handoff : prior.reuse === true });
    const external = route.inbound || template;
    if (external) fields.push({ ...toggle('stopped', 'The other server is stopped'), defaultValue: prior.stopped === true });
    const preparation = template ? [tr(original ? 'Select the original Emby data folder. Keep its databases unchanged.'
      : 'Create the matching users in Emby, then stop it. MediaManager reads this folder and writes the result to a new one.'),
      settings.templatePath ? tr('Emby program data folder') + '\n' + clean(settings.templatePath) : ''] : [];
    const fixedArtwork = route.inbound && settings.metadataPath ? tr('Metadata') + '\n' + clean(settings.metadataPath) : '';
    const step = show(2, 'Folders', [warning(problem), { kind: 'path', text: clean(settings.workspace) }, fixedArtwork,
      ...tips, ...preparation], fields, 'Review', async (values, signal) => {
      if (external && !values.stopped) return paths(route, settings, tips, reason('stopped'), values);
      const { installation, separateMetadata, metadataFolder, delivery: choice, receiver: selected, name, ...input } = values;
      const full = !!instance && choice === 'instance';
      const databaseOnly = !!receiver && (instance ? choice === 'database' : selected === true);
      const separate = mapArtwork && separateMetadata === true;
      if (separate && (typeof metadataFolder !== 'string' || !metadataFolder.trim()))
        return paths(route, settings, tips, reason('artwork'), values);
      const data = await send({ ...input,
        ...full || databaseOnly ? { receiver: full ? 'instance' : true } : name !== undefined && { name },
        ...original && { reuse: true }, ...separate && { metadataFolder },
        ...installation !== undefined && installation !== 'manual' && { installation },
        action: 'review', direction }, signal);
      if (data.problem) return paths(route, settings, tips, reason(data.problem), {
        ...values, stopped: external && values.stopped === true && ['name', 'exists'].includes(data.problem),
      });
      if (!data.id || !data.plan || data.plan.direction !== direction) throw Error('response');
      if (data.plan.receiver !== (full ? instance : databaseOnly ? receiver : undefined) ||
        !!data.plan.wholeInstance !== full || full && data.plan.wholeInstance !== true) throw Error('response');
      reopenFolders = (message, updated) => {
        if (updated && updated.workspace !== settings.workspace) {
          failedImport = undefined;
          return paths(route, updated, tips, reason('changed'));
        }
        return paths(route, updated ?? settings, tips, message, { ...values, stopped: false });
      };
      // Reuse only visible mapping drafts for the same catalog and ordered
      // roots. They go through a new review before any write is possible.
      const previous = failedImport;
      failedImport = undefined;
      const rows = previous?.storage?.folders;
      const next = data.plan.storage?.folders;
      const draft = previous && previous.serverId && previous.serverId === data.plan.serverId &&
        previous.source === data.plan.source && previous.metadata === data.plan.metadata &&
        rows?.length && Array.isArray(next) && next.length === rows.length &&
        rows.every((row, i) => row.identityRoot === next[i]?.identityRoot) && rows.some(row => row.root !== row.identityRoot)
        ? rows.map(row => row.root) : undefined;
      return mapFolders(route, data.id, data.plan, '', draft);
    });
    return navigable(step, 'Back to deployment', () => deploymentPage(deployment));
  }
  /** @type {Field[]} */
  const fields = [select('location', 'Access', fresh ? ['local', 'ssh'] : ['local', 'ssh', 'transfer', 'account'])];
  const inbound = direction.startsWith('from-');
  if (fresh) fields.push(select('target', 'Destination', ['host', 'docker']));
  else {
    const source = select('source', 'Source', ['host', 'docker']);
    const target = select('target', 'Destination', ['host', 'docker']);
    source.label += ' · ' + (inbound ? product : 'MediaManager');
    target.label += ' · ' + (inbound ? 'MediaManager' : product);
    for (const field of [source, target, select('storage', 'Media folders', ['disk', 'mount'])]) {
      field.conditions = [{ effect: 'visible', fieldId: 'location', operator: 'notEqual', value: 'account' }];
      fields.push(field);
    }
  }
  /** @type {Flow['submit']} */
  const deploy = async (values, signal) => {
    deployment = values;
    const route = migrationRoute(direction, { source: String(values.source ?? 'host'), target: String(values.target ?? 'host'),
      storage: String(values.storage ?? 'disk'), location: String(values.location) });
    const heading = [route.sourceName, route.targetName].filter(Boolean).join(' → ');
    if (route.account) {
      const lines = [heading];
      if (inbound) {
        // The signed-in server is MediaManager. Its token must never
        // be sent to a different source or used to describe that source.
        lines.push(tr('Sign in to the source server in this client. Under Manage server, open Migration inventory.'),
          tr('Ask the host operator to stop the source and give MediaManager access to its data folder. Your administrator login alone cannot read those files.'));
      } else {
        if (!inventory) throw Error('request');
        const { values, schema } = await inventory(signal);
        lines.push(String(values.accounts), String(values.folders));
        if (typeof values.overview === 'string') lines.push(values.overview);
        // Reuse only the read-only, scrubbed paths. The full inventory
        // remains available even when it would exceed a connection page.
        const paths = schema.sections.flatMap(section => section.fields)
          .filter(f => ['ProgramData', 'InternalMetadata'].includes(f.id) || /^(library|volume)\.\d+$/.test(f.id))
          .map(f => f.label + '\n' + String(values[f.id])).join('\n\n');
        if (paths && paths.length <= 4800) lines.push(paths);
        lines.push(tr('To export here, choose On the selected server. The host operator will need access to the output folder to start the destination server.'));
      }
      return show(0, 'Migration inventory', lines, undefined, 'Back to deployment', async () => deploymentPage({}));
    }
    const info = await status(signal);
    const tips = [heading,
      route.inbound && route.readVolume ? tr('Stop the source container. Use its persistent data volume, including separate configuration mounts.') : '',
      route.writeVolume ? tr('Mount the new data folder in the destination container. Keep any reused metadata mounted at the same path.') : '',
      values.location === 'transfer' && !(info.instanceReceiver && direction === 'to-jellyfin')
        ? tr('Stage a stopped copy on the receiving host. A database-only transfer can read PostgreSQL there.') : '',
      route.reviewPaths ? tr('Check paths as the target service account. Remount rclone before scanning.') : ''].filter(Boolean);
    if (values.location === 'ssh') tips.push(tr('Verify the SSH host key first. Forward only to your own computer.') +
      '\nssh -a -N -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:18096:127.0.0.1:8096 operator@media-host');
    return info.state === 'idle' ? paths(route, info, tips) : outcome(info);
  };
  /** @param {string} [problem] @param {{archive?:unknown,archiveConfigured?:boolean}} [location] @returns {Page} */
  function backup(problem, location) {
    const instructions = location?.archiveConfigured
      ? tr('The server uses a custom backup location. Check the file set by the administrator.') + '\nMEDIAMANAGER_RECOVERY_ARCHIVE'
      : typeof location?.archive === 'string' && location.archive
        ? tr('Put the backup ZIP at this path on the server, then check again.') + '\n' + clean(location.archive)
        : tr('Reinstalling or changing machines? Place a trusted MediaManager ZIP with the database in the server data directory as restore.zip. Keep your media separately.');
    const step = { ...show(1, 'Restore from a backup', [problem || '', instructions], [], 'Check backup',
      async (_, signal) => {
        const info = await status(signal);
        if (info.state !== 'idle') return outcome(info);
        const result = await send({ action: 'review' }, signal);
        if (result.problem) return backup(reason(result.problem), info);
        return backupReview(result);
      }), details: { label: tr('Server details'), text: [
        tr('Set these paths on the server only if needed.'),
        'MEDIAMANAGER_RECOVERY_ARCHIVE · ' + tr('Backup archive'),
        'MEDIAMANAGER_RECOVERY_STORAGE · ' + tr('Storage connections'),
        'MEDIAMANAGER_RECOVERY_KEY · ' + tr('Original storage key'),
      ].join('\n') } };
    return returnToSetup ? navigable(step, 'Set up server', returnToSetup) : step;
  }
  /** @param {any} result @param {boolean} [edit] @param {string} [message] @param {Values} [prior]
   * @param {boolean} [acceptedEmpty] @returns {Page} */
  function backupReview(result, edit = false, message = '', prior = {}, acceptedEmpty = false) {
    const data = result.backup;
    if (typeof result.id !== 'string' || !result.id || !data?.options?.Database || typeof data.serverId !== 'string' ||
      !Number.isSafeInteger(data.bytes) || !Number.isSafeInteger(data.folders) || !Number.isFinite(Date.parse(data.date))) throw Error('response');
    reviewed = result.id;
    /** @type {(Folder & {editable:boolean})[]} */
    const rows = data.mappings ?? [];
    if (!Array.isArray(rows) || rows.some(row => typeof row?.root !== 'string' || !row.root ||
      typeof row.identityRoot !== 'string' || !row.identityRoot || typeof row.editable !== 'boolean' ||
      !['missing', 'denied', 'other-platform', 'linked', 'unavailable', 'empty', 'readable'].includes(row.status))) throw Error('response');
    if (rows.some(row => row.root.length > 4096 || clean(row.root) !== row.root))
      return show(2, 'Review on the server', [tr('Use the manual inventory for this large plan.')]);
    const editable = rows.filter(row => row.editable);
    const missing = rows.filter(row => !['readable', 'empty'].includes(row.status));
    const empty = rows.some(row => row.status === 'empty');
    const scope = [tr('Database'), data.options.Metadata && tr('Metadata'), data.options.Subtitles && tr('Subtitles'),
      data.options.Trickplay && tr('Preview thumbnails')].filter(Boolean).join(' · ');
    const title = new Date(data.date).toLocaleString(context.locale) + ' · MediaManager ' + clean(data.version);
    /** @param {Folder[]} folders @returns {Block[]} */
    const inventoryRows = folders => folders.flatMap((row, i) => folderBlocks(row, i, mediaPath(row)));
    if (missing.some(row => !row.editable)) {
      const notice = tr('Check the storage connections for this virtual folder.') + '\nMEDIAMANAGER_RECOVERY_STORAGE';
      const lines = [notice, ...missing.map(mediaPath)].join('\n');
      return lines.length <= 7000 ? backup(lines) : readInventory(inventoryRows(missing), undefined, '', () => backup(notice));
    }
    if (edit || missing.length || empty && !acceptedEmpty) {
      /** @type {Field[]} */
      const paths = editable.map((row, i) => ({ id: 'folder' + i, label: tr('Server folder') + (editable.length > 1 ? ' ' + (i + 1) : ''),
        description: tr('Source') + ' · ' + clean(row.identityRoot) + '\n' + tr(row.status),
        defaultValue: prior['folder' + i] ?? row.root, kind: 'text', required: true }));
      const confirm = empty ? [toggle('allowEmpty', 'I checked the mounts. The folders marked empty should be empty.')] : [];
      const fixed = rows.filter(row => !row.editable);
      const notes = [message, title, tr('Enter the folders visible to the destination service. Media stays in place. The saved connections will be read-only.')];
      const instructions = [...notes, ...fixed.map(mediaPath)];
      const paged = fixed.length > 0 && (instructions.length > 125 || connectionCopy(...instructions).description.length > 8000);
      /** @type {Flow['submit']} */
      const remap = async (values, signal) => {
        const paths = editable.map((_, i) => String(values['folder' + i] ?? '').trim());
        const consent = empty && values.allowEmpty === true && paths.every((path, i) => path === editable[i]?.root);
        if (!editable.length) return backupReview(result, false, consent ? '' : reason('confirm'), values, consent);
        const next = await submitFolders(reviewed, paths, signal);
        if (next.problem === 'changed') return backup(reason(next.problem));
        if (next.problem) return backupReview(result, true, reason(next.problem), values);
        const updated = next.backup?.mappings;
        if (!Array.isArray(updated) || updated.length !== rows.length || next.backup.serverId !== data.serverId ||
            rows.some((row, i) => updated[i]?.identityRoot !== row.identityRoot || updated[i]?.editable !== row.editable))
          throw Error('response');
        return backupReview(next, false, '', {}, consent &&
          rows.every((row, i) => row.root === updated[i].root && row.status === updated[i].status));
      };
      return paged ? readInventory(inventoryRows(fixed), undefined, '',
        previous => editFolders(notes, paths, remap, previous, false, confirm))
        : editFolders(instructions, paths, remap, undefined, false, confirm);
    }
    const summary = [title, scope + '\n' + tr('Media folders') + ' · ' + data.folders];
    const notice = tr('The server will restart at this address. Your current instance stays available until you choose to switch.');
    const lines = [...summary, ...rows.map(mediaPath), notice];
    /** @type {Flow['submit']} */
    const restore = async (values, signal) => {
      if (values.decision === 'folders' && editable.length) return backupReview(result, true);
      if (values.decision === 'cancel') {
        await send({ action: 'cancel', id: reviewed }, signal);
        reviewed = '';
        return show(2, 'Restore from a backup', [tr('The current server is unchanged.')]);
      }
      if (values.decision !== 'restore') throw Error('invalid-setting');
      running = reviewed;
      reviewed = '';
      let started;
      try { started = await send({ action: 'execute', id: running, confirm: true, maintenance: true, ...empty && { allowEmpty: true } }, signal); }
      catch (error) {
        if (signal.aborted || error instanceof Error && ['forbidden', 'unauthorized'].includes(error.message)) throw error;
        return outcome(await status(signal));
      }
      if (started.problem) return outcome(started);
      if (started.id !== running || started.direction !== direction) throw Error('response');
      return outcome(started);
    };
    /** @param {() => Page} [previous] @returns {Page} */
    function choose(previous) {
      const decision = show(2, 'Review', previous ? [...summary, notice] : lines,
        [{ id: 'decision', kind: 'select', label: tr('Action'), required: true,
          defaultValue: 'cancel', options: [{ value: 'restore', label: tr('Restore to a new instance') },
            ...editable.length ? [{ value: 'folders', label: tr('Change media folders') }] : [],
            { value: 'cancel', label: tr('Keep the current server') },
            ...previous ? [{ value: 'previous', label: tr('Previous page') }] : []] }], 'Continue',
        (values, signal) => previous && values.decision === 'previous' ? Promise.resolve(previous()) : restore(values, signal));
      if (!decision.schema) return decision;
      return { ...decision, choiceButtons: true, ...previous && { backChoice: 'previous' },
        choiceHints: [{ icon: 'history' }, ...editable.length ? [{ icon: /** @type {const} */ ('folder') }] : [],
          { icon: 'server' }, ...previous ? [{ icon: /** @type {const} */ ('folder') }] : []],
        details: { label: tr('Server details'), text: 'ID · ' + clean(data.serverId) + '\n' + capacity(String(data.bytes)) } };
    }
    return lines.length > 127 || connectionCopy(...lines).description.length > descriptionLimit
      ? readInventory(inventoryRows(rows), undefined, '', choose) : choose();
  }
  /** @param {Values} values @returns {Page} */
  function deploymentPage(values) {
    const options = fields.map(field => field.options?.some(option => option.value === values[field.id])
      ? { ...field, defaultValue: values[field.id] } : field);
    const step = show(0, 'Deployment', [tr('Choose where each service runs. No connection is made yet.')], options, 'Continue', deploy);
    return returnToSetup ? navigable(step, 'Set up server', returnToSetup) : step;
  }
  const page = recovering ? backup() : deploymentPage({});
  /** @param {Page} page @returns {Page} */
  function reconnect(page) {
    submit = (_, signal) => poll(signal);
    return { ...page, pollIntervalMs: 1500, submitLabel: tr('Check progress') };
  }
  /** @param {AbortSignal} signal @returns {Promise<Page>} */
  async function poll(signal) {
    if (switching && probe) {
      const current = switching;
      const state = await probe(current.expected, signal).catch(() => undefined);
      if (signal.aborted) throw Error('aborted');
      if (state === 'ready') {
        switching = undefined;
        return firstRun ? { title: tr('Verification complete'), returnToSignIn: true }
          : show(4, 'Verification complete', current.verified);
      }
      if (state === 'ambiguous') {
        switching = undefined;
        const review = show(4, 'Review on the server', [
          warning(tr('The server ID cannot distinguish these installations. Check the active instance on the host before signing in.')),
          current.page.description ?? '',
        ]);
        return { ...review, ...current.page.details && { details: current.page.details } };
      }
      if (state === 'other' || ++current.attempts >= 20) {
        const message = state === 'other'
          ? tr('This address is serving a different server or setup is incomplete. Do not enter your password.')
          : tr('The new server could not be verified. Check its address and port before signing in.');
        const review = show(4, 'Review on the server', [warning(message), current.page.description ?? ''], [], 'Check progress', async (_, next) => {
          current.attempts = 0;
          return poll(next);
        });
        return { ...review, ...current.page.details && { details: current.page.details } };
      }
      if (state === 'previous' && current.attempts > 2) {
        const previous = await status(signal);
        if (previous.state === 'failed' && previous.problem !== 'active') {
          switching = undefined;
          return outcome(previous);
        }
        if (previous.state === 'done' && previous.activation?.serverId === current.expected) {
          switching = undefined;
          return outcome(previous, tr('The current server is unchanged.'));
        }
      }
      return reconnect(current.page);
    }
    if (!running || completed) throw Error('configuration-changed');
    return outcome(await status(signal));
  }
  // Decorate only the public page. Polls can reuse an earlier receipt, and
  // returning to setup already supplies the original server identity.
  /** @param {Page} current */
  const present = current => current.returnToSignIn || current.blocks?.[0]?.kind === 'identity' && current.blocks[0].text === address
    ? current : serverPage(current, address, serverName);
  return { page: present(page), poll: async signal => present(await poll(signal)),
    submit: async (values, signal) => present(await submit(values, signal)), async dispose() {
    if (reviewed && !running) await send({ action: 'cancel', id: reviewed }, AbortSignal.timeout(3000)).catch(() => undefined);
    if (completed) await send({ action: 'acknowledge', id: completed }, AbortSignal.timeout(3000)).catch(() => undefined);
  } };
}
