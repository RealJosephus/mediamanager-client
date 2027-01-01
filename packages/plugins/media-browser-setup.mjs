// @ts-check
import { localeChoices } from './media-browser-locales.mjs';
import { atLeast } from './presentation.mjs';
import { libraryDraft, libraryTypes, newLibrary } from './media-browser-libraries.mjs';
import { connectionCopy, connectionIdentity } from './connection-copy.mjs';

/** @typedef {import('./media-browser-access.mjs').Page} Page */
/** @typedef {import('./media-browser-access.mjs').Field} Field */
/** @typedef {import('./media-browser-access.mjs').Info} Info */
/** @typedef {import('./media-browser-access.mjs').Flow['submit']} Submit */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */
/** @typedef {{authenticate(id: string, username: string, password: string, signal: AbortSignal): Promise<void>,
 * providers(signal: AbortSignal): Promise<{options: {value:string,label:string}[],
 * open(type:string):Promise<{fields:Field[],problem?(error:unknown):string|undefined,save(input:Values, signal:AbortSignal):Promise<string>}>}>}} StorageSetup */
/** @typedef {{ request: import('./media-browser-admin.mjs').AdminRequest, info: Info,
 *   family: import('./media-browser-access.mjs').Family, tr: ReturnType<typeof import('./localize.mjs').localize>, target: string,
 *   storage?:StorageSetup, chooseSetup?: (resume: () => Page) => Page, identify(signal: AbortSignal, progress?: boolean): Promise<Info>,
 *   step(page: Page, submit: Submit): Page, choice: typeof import('./media-browser-access.mjs').choice,
 *   form: typeof import('./media-browser-access.mjs').form, verify(signal: AbortSignal): Promise<void> }} Setup */

/** @param {unknown} error */
function status(error) { return /** @type {{status?: number}} */ (error)?.status; }

/** @param {Setup} setup @param {AbortSignal | undefined} signal @returns {Promise<Page>} */
export async function setupServer({ request, info, family, tr, target, step, choice, form, verify, identify, storage, chooseSetup }, signal) {
  const emby = family === 'emby', own = family === 'mediamanager';
  const upnp = emby || (family === 'jellyfin' && !atLeast(info.Version, '10.11'));
  const preview = own ? 'Startup/User?preview=true' : 'Startup/User';
  const configPath = 'Startup/Configuration', libraries = 'Library/VirtualFolders';
  const drives = 'Environment/Drives' + (own ? '?purpose=library' : '');
  let noMounts = false;
  let connect = false, authenticated = false;
  let resuming = info.SetupProgress?.HasAccount === true, keepAdministrator = info.SetupProgress?.HasPassword === true;
  let savedSettings = '', savedNetwork = '';
  const labels = [tr('Server settings'), tr('Media libraries'), tr('Set up administrator')];
  /** @param {number} current @returns {Setup['step']} */
  function stage(current) {
    return (page, submit) => step({ ...page, progress: { labels: [...labels], current } }, submit);
  }
  /** @param {string} path @param {AbortSignal | undefined} signal */
  const read = async (path, signal) => (await request(path, { signal })).json();
  /** @param {AbortSignal | undefined} signal */
  async function configuration(signal) {
    const response = await request(configPath, { signal });
    const data = await response.json(), tag = response.headers.get('ETag');
    if (!data || typeof data !== 'object' || Array.isArray(data) || own && (!tag || !/^"[^"]+"$/.test(tag))) throw Error('response');
    return { data, tag: own ? tag : null };
  }
  const pending = configuration(signal);
  // Some Emby setups only accept the interface language. Older ones
  // expose library defaults here as well. Follow the actual response.
  /** @param {string} key @param {string} route */
  const choices = (key, route) => emby
    ? pending.then(({ data }) => Object.hasOwn(data, key) ? read(route, signal) : undefined)
    : read(route, signal);
  const [before, languages, cultures, countries] = await Promise.all([pending, read('Localization/Options', signal),
    choices('PreferredMetadataLanguage', 'Localization/Cultures'), choices('MetadataCountryCode', 'Localization/Countries')]);
  let original = before.data;
  /** @type {Field[]} */
  const fields = [];
  if (own || Object.hasOwn(original, 'ServerName') || family === 'jellyfin' && atLeast(info.Version, '10.11')) {
    fields.push({ id: 'ServerName', kind: 'text', label: tr('Server name'),
    required: true, defaultValue: original.ServerName || info.ServerName || '' });
  }
  for (const [id, label, rows, key, display, fallback] of [
    ['UICulture', 'Server language', languages, 'Value', 'Name', 'en-US'],
    ['PreferredMetadataLanguage', 'Metadata language', cultures, 'TwoLetterISOLanguageName', 'DisplayName', 'en'],
    ['MetadataCountryCode', 'Metadata country', countries, 'TwoLetterISORegionName', 'DisplayName', 'US'],
  ]) {
    if (emby && id !== 'UICulture' && !Object.hasOwn(original, id)) continue;
    const options = localeChoices(rows, key, display, original[id]);
    fields.push({ id, label: tr(label), kind: 'select', options, required: true,
      defaultValue: options.find(option => option.value === (original[id] || fallback))?.value ?? options[0]?.value });
  }
  fields.push({ id: 'network', kind: 'switch', label: tr('Change network settings'), defaultValue: false });
  /** @type {Field['conditions']} */
  const enabled = [{ fieldId: 'network', effect: 'visible', operator: 'equal', value: true }];
  if (!emby) fields.push({ id: 'remote', kind: 'switch', label: tr('Allow remote access'), defaultValue: false, conditions: enabled });
  if (upnp) fields.push({ id: 'mapping', kind: 'switch', label: tr('Enable automatic port mapping'), defaultValue: false, conditions: enabled });
  if (emby) fields.push({ id: 'terms', kind: 'switch', defaultValue: false, label: tr('I accept the Emby terms of use'),
    description: 'https://emby.media/terms\nhttps://emby.media/privacy' });

  /** @type {ReturnType<typeof newLibrary>[]} */
  const additions = [];
  /** @type {string[]} */
  let existing = [];
  /** @type {Values} */
  let settings = {};
  /** @type {Values} */
  let draft = {};
  /** @type {string | undefined} */
  let draftName;
  /** @param {AbortSignal} signal */
  async function folders(signal) {
    const data = await read(libraries + (emby ? '/Query' : ''), signal);
    const rows = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Name !== 'string')) throw Error('response');
    return /** @type {{Name:string, CollectionType?:string|null, Locations?:string[], RefreshStatus?:string, ItemId?:string}[]} */ (rows);
  }
  /** @param {Awaited<ReturnType<typeof folders>>} rows @param {ReturnType<typeof newLibrary>} item */
  function matchesSavedLibrary(rows, item) {
    const sameName = rows.filter(row => row.Name.toLowerCase() === item.name.toLowerCase());
    const record = sameName[0];
    return sameName.length === 1 && record?.Name === item.name &&
      (record.CollectionType === null ? 'mixed' : record.CollectionType) === item.collectionType &&
      Array.isArray(record.Locations) && record.Locations.length === item.paths.length &&
      item.paths.every(path => record.Locations?.includes(path));
  }
  /** @param {AbortSignal} signal */
  const list = async signal => (await folders(signal)).map(row => row.Name);
  /** @param {string} [problem] @returns {Page} */
  function preferences(problem) {
    const copy = connectionCopy(connectionIdentity(target), problem && { kind: 'warning', text: problem },
      keepAdministrator && { kind: 'note', text: tr('This administrator already has a password. It will not be changed.') });
    const parent = !resuming && chooseSetup;
    const inputs = fields.map(field => ({ ...field, defaultValue: draft[field.id] ?? field.defaultValue,
      ...parent && { visibleWhen: { fieldId: 'action', equals: 'continue' } } }));
    return stage(0)({ ...form(tr(resuming ? 'Continue server setup' : 'Server settings'), copy.description, tr('Continue'), [
      ...parent ? [choice(tr('Action'), 'continue', [
        { value: 'continue', label: tr('Continue') }, { value: 'back', label: tr('Set up server') },
      ])] : [], ...inputs,
    ]), ...parent && { formButtons: true }, ...copy }, async (values, signal) => {
      if (parent && values.action === 'back') return parent(() => preferences());
      draft = { ...draft, ...values };
      settings = values;
      if (emby && values.terms !== true) return preferences(tr('Review and accept the terms before continuing.'));
      existing = await list(signal);
      if (own) {
        const roots = await read(drives, signal);
        if (!Array.isArray(roots)) throw Error('response');
        noMounts = roots.length === 0;
      } else noMounts = false;
      return libraryPage(resuming ? tr('Continue setup. Saved libraries are listed first. Only entries marked + still need to be created.') : undefined);
    });
  }
  /** @param {ReturnType<typeof newLibrary>} entry */
  const contentType = entry => tr(libraryTypes.find(type => type.value === entry.collectionType)?.label ?? entry.collectionType);
  const draftFolders = () => additions.map(entry => '+ ' + entry.name + ' · ' + contentType(entry) +
    ' · ' + entry.paths.join('\n  ')).join('\n\n');
  const folderDetails = () => additions.length ? { details: { label: tr('Media folders'), text: draftFolders() } } : {};
  /** @param {string} [message] @returns {Page} */
  function libraryPage(message) {
    const empty = noMounts && !additions.length;
    const copy = connectionCopy(message && { kind: 'note', text: message },
      !!existing.length && { kind: 'fact', label: tr('Media libraries'), text: existing.join('\n') },
      ...additions.map(entry => ({ kind: /** @type {const} */ ('fact'), label: '+ ' + entry.name, text: contentType(entry) })),
      empty ? tr('No media folders are mounted. Create the administrator first, then connect a folder here. You can also use Storage connections after signing in.')
        : !existing.length && !additions.length && tr('No media folders'),
      !!additions.length && !authenticated && !message && tr('New libraries will be created when you finish setup.'));
    const options = [
        ...storage && (noMounts || authenticated) ? [{ value: 'connect', label: tr(authenticated ? 'Connect a folder' : 'Add a library') }] : [],
        ...noMounts ? [] : [{ value: 'browse', label: tr('Browse server folders') },
          { value: 'manual', label: tr('Enter a folder path') }],
        ...additions.length ? [{ value: 'edit', label: tr('Edit or remove a library') }] : [],
        { value: 'account', label: tr(authenticated && additions.length ? 'Save changes'
          : !authenticated && keepAdministrator ? 'Continue server setup'
          : !authenticated && (additions.length || existing.length) ? 'Set up administrator' : 'Set up libraries later') },
        ...authenticated ? [] : [{ value: 'settings', label: tr('Server settings') }],
    ];
    /** @type {Record<string, import('../plugin-sdk/src/index.ts').ConnectionChoiceHint>} */
    const hints = { connect: { icon: 'link' }, browse: { icon: 'folder' }, manual: { icon: 'edit' },
      edit: { icon: 'library' }, settings: { icon: 'settings' },
      account: { icon: authenticated ? 'check' : 'user', primary: !!(additions.length || existing.length || keepAdministrator) } };
    return stage(authenticated ? 2 : 1)({ choiceButtons: true, ...!authenticated && { backChoice: 'settings' },
      choiceHints: options.map(option => hints[option.value] ?? { icon: 'folder' }),
      ...form(tr('Media libraries'), copy.description, tr('Continue'), [choice(tr('Action'), 'account', options)]), ...copy, ...folderDetails()
    }, async ({ action }, signal) => {
      if (action === 'settings' && !authenticated) return preferences();
      if (action === 'manual' && !noMounts) return addFolder();
      if (action === 'browse' && !noMounts) return browse([], signal);
      if (action === 'edit' && additions.length) return manage();
      if (action !== 'account' && !(action === 'connect' && storage)) throw Error('invalid-setting');
      if (authenticated) return action === 'connect' ? connectFolder(signal) : saveLibraries(signal);
      connect = action === 'connect';
      await verify(signal);
      const user = await read(preview, signal);
      if (typeof user?.Name !== 'string') throw Error('response');
      return review(user.Name, keepAdministrator ? tr('This administrator already has a password. It will not be changed.') : undefined,
        keepAdministrator);
    });
  }
  /** @returns {Page} */
  function manage() {
    const buttons = additions.length < 6 && additions.every(item => item.name.length <= 128);
    const copy = connectionCopy(connectionIdentity(String(settings.ServerName || target)));
    return stage(authenticated ? 2 : 1)({ choiceButtons: buttons, blocks: copy.blocks, ...folderDetails(),
      ...buttons && { backChoice: 'cancel', choiceHints: [
        ...additions.map(entry => ({ icon: /** @type {const} */ ('library'), description: contentType(entry) })),
        { icon: 'library' },
      ] },
      ...form(tr('Edit or remove a library'), copy.description, tr('Continue'), [
      choice(tr('Library name'), '0', [...additions.map(({ name }, i) => ({ value: String(i), label: name })),
        { value: 'cancel', label: tr('Back to libraries') }]),
    ]) }, async ({ action }) => {
      if (action === 'cancel') return libraryPage();
      const index = Number(action), item = additions[index];
      if (!item || String(index) !== action) throw Error('invalid-setting');
      return addFolder(libraryDraft(item), index, item.paths.length);
    });
  }
  /** @param {string[]} stack @param {AbortSignal} signal @param {number} [append] @returns {Promise<Page>} */
  async function browse(stack, signal, append) {
    const path = stack[stack.length - 1];
    const raw = !path ? await read(drives, signal) : emby
      ? await (await request('Environment/DirectoryContents', { method: 'POST', signal,
        body: JSON.stringify({ path, includeFiles: false, includeDirectories: true }) })).json()
      : await read('Environment/DirectoryContents?' + new URLSearchParams({ path, includeFiles: String(own),
        includeDirectories: 'true', ...own && { purpose: 'library' } }), signal);
    const rows = Array.isArray(raw) ? raw : raw?.Items;
    if (!Array.isArray(rows)) throw Error('response');
    const folders = rows.filter(row => ['Directory', 'NetworkShare'].includes(row?.Type)
      && typeof row.Path === 'string' && row.Path && row.Path.length <= 4096 && !stack.includes(row.Path));
    const description = path && own && !rows.length ? path + '\n' + tr('The folder is empty.') : path || target;
    const buttons = (path || folders.length) && folders.length <= (path ? 3 : 5)
      && folders.every(row => String(row.Name || row.Path).length <= 128);
    return stage(authenticated ? 2 : 1)({ choiceButtons: !!buttons, ...buttons && { backChoice: path ? 'parent' : 'cancel' },
      ...form(tr('Browse server folders'), description, tr('Continue'), [
      choice(tr('Media folder'), path ? 'use' : folders.length ? '0' : 'cancel', [
        ...path ? [{ value: 'use', label: tr('Use this folder') }, { value: 'parent', label: tr('Parent folder') }] : [],
        ...folders.map((row, i) => ({ value: String(i), label: String(row.Name || row.Path) })),
        { value: 'cancel', label: tr('Back to libraries') },
      ]),
    ]) }, async ({ action }, next) => {
      if (action === 'cancel') return libraryPage();
      if (action === 'use' && path) {
        const item = append === undefined ? undefined : additions[append];
        if (!item) return addFolder({ libraryPath: path });
        return addFolder({ ...libraryDraft(item), ['folder' + item.paths.length]: path }, append, item.paths.length + 1);
      }
      if (action === 'parent' && path) return browse(stack.slice(0, -1), next, append);
      const selected = folders[Number(action)];
      if (!selected || String(Number(action)) !== action) throw Error('invalid-setting');
      return browse([...stack, selected.Path], next, append);
    });
  }
  /** @param {Values} [values] @param {number} [index] @param {number} [count] @param {string} [problem] @returns {Page} */
  function addFolder(values = {}, index, count = 1, problem) {
    const item = index === undefined ? undefined : additions[index];
    const when = { fieldId: 'action', equals: 'add' };
    const ids = Array.from({ length: count }, (_, i) => i ? 'folder' + i : 'libraryPath');
    /** @type {Field[]} */
    const fields = [
      choice(tr('Action'), 'add', [{ value: 'add', label: tr(item ? 'Save changes' : 'Add library') },
        ...item && !noMounts ? [{ value: 'browse', label: tr('Browse server folders') + ' · ' + tr('Add folder') }] : [],
        ...item ? [{ value: 'remove', label: tr('Remove library') }] : [],
        { value: 'cancel', label: tr('Back to libraries') }]),
      { id: 'libraryName', kind: 'text', label: tr('Library name'), required: true, visibleWhen: when },
      { id: 'collection', kind: 'select', label: tr('Content type'), required: true, defaultValue: 'movies', visibleWhen: when,
        options: libraryTypes.map(({ value, label }) => ({ value, label: tr(label) })) },
      ...ids.map((id, i) => /** @type {Field} */ ({ id, kind: 'text', label: tr('Media folder') + (i ? ' ' + (i + 1) : ''),
        required: i === 0, visibleWhen: when })),
      { id: 'extra', kind: 'text', label: tr('Add folder'), visibleWhen: when },
      { id: 'scanAfterCreate', kind: 'switch', label: tr('Scan after adding'), defaultValue: true, visibleWhen: when },
    ];
    return stage(authenticated ? 2 : 1)({ formButtons: !item, ...form(tr(item ? 'Edit or remove a library' : 'Add a library'),
      problem || item?.name || info.ServerName || target, tr(item ? 'Continue' : 'Add library'),
      fields.map(field => ({ ...field, defaultValue: field.id === 'action' ? 'add' : values[field.id] ?? field.defaultValue }))),
      ...problem && connectionCopy({ kind: 'warning', text: problem }) },
    async (input, signal) => {
      if (input.action === 'cancel') return libraryPage();
      if (input.action === 'browse' && item && !noMounts) return browse([], signal, index);
      if (input.action === 'remove' && index !== undefined && item) {
        additions.splice(index, 1);
        return libraryPage();
      }
      if (input.action !== 'add') throw Error('invalid-setting');
      const paths = [...ids, 'extra'].flatMap(id => typeof input[id] === 'string' && input[id] ? [input[id]] : []);
      if (new Set(paths).size !== paths.length) return addFolder(input, index, count, tr('This folder is already in this library.'));
      let entry;
      try {
        entry = newLibrary(input, paths.slice(1));
        if (own && /["<>|:*?]|[. ]$/u.test(entry.name)) throw Error('invalid-setting');
      } catch { return addFolder(input, index, count, tr('Check the library name and folder paths.')); }
      const names = [...existing, ...additions.filter(other => other !== item).map(other => other.name)];
      if (names.some(name => name.toLowerCase() === entry.name.toLowerCase()))
        return addFolder(input, index, count, tr('A library with that name already exists.'));
      const failed = await checkPaths(entry.paths, signal);
      if (failed) return addFolder(input, index, count, failed);
      additions[index ?? additions.length] = entry;
      return libraryPage();
    });
  }

  /** @param {string[]} paths @param {AbortSignal} signal */
  async function checkPaths(paths, signal) {
    if (!own) return;
    for (const path of paths) {
      try {
        const query = new URLSearchParams({ path, includeFiles: 'false', includeDirectories: 'false', purpose: 'library' });
        if (!Array.isArray(await read('Environment/DirectoryContents?' + query, signal))) throw Error('response');
      } catch (error) {
        if (signal.aborted || status(error) === 401) throw error;
        return tr('The server cannot read this folder. Check the mount and permissions.') + '\n' + path;
      }
    }
  }

  /** @param {string} originalName @param {string} [message] @param {boolean} [configured] @returns {Page} */
  function review(originalName, message, configured = false) {
    const details = fields.filter(f => f.id !== 'terms' && settings[f.id] !== undefined).map(field => {
      const value = settings[field.id];
      return field.label + ' · ' + (field.options?.find(option => option.value === value)?.label ??
        (typeof value === 'boolean' ? tr(value ? 'Enabled' : 'Disabled') : value));
    });
    const when = { fieldId: 'action', equals: 'finish' };
    const libraryNames = [...existing, ...additions.map(entry => entry.name)];
    const copy = connectionCopy(connectionIdentity(String(settings.ServerName || target)),
      message && { kind: configured ? 'note' : 'warning', text: message },
      libraryNames.length > 0 && { kind: 'fact', label: tr('Media libraries'), text: libraryNames.join(' · ') }, configured && originalName,
      !!settings.network && tr('Change network settings'), !!settings.remote && tr('Allow remote access'),
      !!settings.mapping && tr('Enable automatic port mapping'));
    const finish = configured ? tr('Keep the existing administrator and finish')
      : tr(connect ? 'Create administrator and connect a folder' : 'Create administrator and finish');
    return stage(2)({ formButtons: true, blocks: copy.blocks, details: { label: tr('Server details'),
      text: [target, ...details, ...existing, draftFolders(), tr('Some changes may already be saved if setup is interrupted.')].filter(Boolean).join('\n') },
      ...form(tr(configured ? 'Review server setup' : 'Set up administrator'), copy.description, finish, [
      choice(tr('Action'), 'finish', [
        { value: 'finish', label: finish },
        { value: 'back', label: tr('Back to libraries') },
      ]),
      ...configured ? [] : /** @type {Field[]} */ ([
        { id: 'username', kind: 'text', label: tr('Username'), autocomplete: 'username', required: true, defaultValue: draftName ?? originalName, visibleWhen: when },
        { id: 'password', kind: 'secret', label: tr('New password'), autocomplete: 'new-password', required: true, visibleWhen: when },
        { id: 'confirm', kind: 'secret', label: tr('Repeat new password'), autocomplete: 'new-password', confirmSecret: 'password', required: true, visibleWhen: when },
      ]),
    ]) }, async (values, signal) => {
      if (values.action === 'back') return libraryPage();
      if (values.action !== 'finish') throw Error('invalid-setting');
      if (!configured && typeof values.username === 'string') draftName = values.username;
      if (!configured && (typeof values.password !== 'string' || !values.password.trim() || values.password !== values.confirm)) {
        return review(originalName, tr('Enter the same non-empty password twice.'));
      }
      await verify(signal);
      const [current, user, rows] = await Promise.all([configuration(signal), read(preview, signal), list(signal)]);
      if (current.tag !== before.tag || JSON.stringify(current.data) !== JSON.stringify(original) || user?.Name !== originalName)
        throw Error('configuration-changed');
      existing = rows;
      const conflict = conflictingDraft();
      if (conflict) return conflict;
      for (const [index, item] of additions.entries()) {
        const failed = await checkPaths(item.paths, signal);
        if (failed) return addFolder(libraryDraft(item), index, item.paths.length, failed);
      }
      const updated = { ...current.data };
      for (const field of fields) if (field.kind !== 'switch') updated[field.id] = settings[field.id];
      const network = { ...!emby && { EnableRemoteAccess: settings.remote === true },
        ...upnp && { EnableAutomaticPortMapping: settings.mapping === true } };
      const networkBody = JSON.stringify(network), configBody = JSON.stringify(updated);
      try {
        if (!configured) {
          if (typeof values.username !== 'string' || !values.username.trim()) throw Error('invalid-setting');
          try {
            if (own && !originalName) await read('Startup/User', signal);
            await request('Startup/User', { method: 'POST', signal, body: JSON.stringify({ Name: values.username.trim(), Password: values.password }) });
          } catch (error) {
            if (status(error) === 403 && !emby) {
              await verify(signal);
              keepAdministrator = true;
              return review(originalName, tr('This administrator already has a password. It will not be changed.'), true);
            }
            throw error;
          }
        }
        if (savedSettings !== configBody && !(own && resuming && configBody === JSON.stringify(current.data)))
          await request(configPath, { method: 'POST', signal, body: configBody,
            ...current.tag && { headers: { 'If-Match': current.tag } } });
        for (const item of additions) await request(item.url, { method: 'POST', signal, body: item.body });
        if (settings.network === true && savedNetwork !== networkBody) {
          await request('Startup/RemoteAccess', { method: 'POST', signal, body: networkBody });
          savedNetwork = networkBody;
        }
        await request('Startup/Complete', { method: 'POST', signal });
      } catch (error) {
        if (!own || signal.aborted) throw error;
        return recoverSetup(configBody, signal);
      }
      let result;
      try { result = await identify(signal); }
      catch (error) {
        if (!own || signal.aborted) throw error;
        return checkSaved(next => recoverSetup(configBody, next, true));
      }
      if (result.Id !== info.Id || result.Version !== info.Version ||
        (result.StartupWizardCompleted !== true && !(emby && result.StartupWizardCompleted == null))) {
        if (own) return checkSaved(next => recoverSetup(configBody, next, true), true);
        throw Error('response');
      }
      if (connect && storage) {
        additions.length = 0;
        const name = configured ? originalName : String(values.username).trim();
        return configured ? signIn(name) : authorize(name, String(values.password), signal);
      }
      return complete();
    });
  }
  /** A failed read after a write must not leave the original submit handler or password form active.
   * @param {(signal:AbortSignal) => Promise<Page>} retry @param {boolean} [changed] @returns {Page} */
  function checkSaved(retry, changed = false) {
    const copy = connectionCopy(connectionIdentity(target), { kind: 'warning',
      text: tr(changed ? 'This connection has changed. Check the saved folders before continuing.'
        : 'The connection was interrupted. Check what was saved before you continue.') });
    return stage(2)({ ...form(tr('Continue server setup'), copy.description, tr('Check saved changes')), ...copy },
      (_, next) => retry(next));
  }
  /** @param {string} submitted @param {AbortSignal} signal @param {boolean} [completed] @returns {Promise<Page>} */
  async function recoverSetup(submitted, signal, completed = false) {
    try { return await reconcile(submitted, signal, completed); }
    catch (error) {
      if (signal.aborted) throw error;
      return checkSaved(next => recoverSetup(submitted, next, completed),
        error instanceof Error && error.message === 'configuration-changed');
    }
  }
  /** Read back a possibly committed write. Never replay a password, or assume a matching name is our library.
   * @param {string} submitted @param {AbortSignal} signal @param {boolean} completed @returns {Promise<Page>} */
  async function reconcile(submitted, signal, completed) {
    const progress = await identify(signal, true);
    if (progress?.Id !== info.Id || progress.Version !== info.Version) throw Error('configuration-changed');
    if (progress.StartupWizardCompleted === true) return connect ? signIn(draftName || '') : complete();
    if (completed || progress.StartupWizardCompleted !== false || typeof progress.SetupProgress?.HasAccount !== 'boolean'
      || typeof progress.SetupProgress.HasPassword !== 'boolean' || progress.SetupProgress.HasPassword && !progress.SetupProgress.HasAccount
      || keepAdministrator && !progress.SetupProgress.HasPassword) throw Error('configuration-changed');
    const [snapshot, rows] = await Promise.all([configuration(signal), folders(signal)]);
    const saved = JSON.stringify(snapshot.data);
    if (saved !== submitted && saved !== JSON.stringify(original)) throw Error('configuration-changed');
    if (saved === submitted) savedSettings = saved;
    before.tag = snapshot.tag;
    original = snapshot.data;
    resuming = progress.SetupProgress.HasAccount === true;
    keepAdministrator = progress.SetupProgress.HasPassword === true;
    existing = rows.map(row => row.Name);
    for (const [index, item] of [...additions.entries()].reverse()) {
      if (matchesSavedLibrary(rows, item)) additions.splice(index, 1);
    }
    return conflictingDraft() ?? libraryPage([tr('The connection was interrupted. Check what was saved before you continue.'),
      tr('Continue setup. Saved libraries are listed first. Only entries marked + still need to be created.')].join('\n'));
  }
  /** @returns {Page | undefined} */
  function conflictingDraft() {
    const index = additions.findIndex(item => existing.some(name => name.toLowerCase() === item.name.toLowerCase()));
    const item = additions[index];
    if (item) return addFolder(libraryDraft(item), index, item.paths.length, tr('A library with that name already exists.'));
  }
  /** @param {string} [message] @returns {Page} */
  function complete(message) {
    const later = storage && !additions.length && !existing.length;
    return { title: tr('Server setup complete'), description: [message, tr('Sign in with the administrator account.'),
      later && tr('To add a library later, open Settings → Manage server → Media libraries. Choose Connect a folder for a local disk or Storage connections for a network service.')].filter(Boolean).join('\n') };
  }
  /** @param {string} name @returns {Page} */
  function signIn(name) {
    return stage(2)(form(tr('Server setup complete'), tr('The server is ready. Sign in as administrator to continue.'), tr('Continue'), [
      { id: 'username', label: tr('Username'), kind: 'text', defaultValue: name, required: true },
      { id: 'password', label: tr('Administrator password'), kind: 'secret', required: true },
    ]), async (values, signal) => authorize(String(values.username).trim(), String(values.password), signal));
  }
  /** @param {string} name @param {string} password @param {AbortSignal} signal @returns {Promise<Page>} */
  async function authorize(name, password, signal) {
    if (!storage) throw Error('unsupported');
    try { await storage.authenticate(info.Id, name, password, signal); }
    catch (error) {
      if (signal.aborted || error instanceof Error && error.message === 'configuration-changed') throw error;
      return signIn(name);
    }
    authenticated = true;
    labels.splice(0, labels.length, tr('Set up administrator'), tr('Connect a folder'), tr('Media libraries'));
    existing = await list(signal);
    return connectFolder(signal);
  }
  /** @param {AbortSignal} signal @returns {Promise<Page>} */
  async function connectFolder(signal) {
    if (!authenticated || !storage) throw Error('unauthorized');
    const providers = await storage.providers(signal);
    const help = tr('Use the path on the server. In Docker, enter the path inside the container. For network storage, choose its service or a mounted folder.');
    const options = [...providers.options].sort((a, b) => Number(b.value === 'local') - Number(a.value === 'local'));
    options.push({ value: 'cancel', label: tr('Back to libraries') });
    const initial = options.find(row => row.value === 'local') ?? options[0];
    if (!initial || !providers.options.length) return complete(help);
    return stage(1)({ choiceButtons: options.length <= 6, ...options.length <= 6 && { backChoice: 'cancel' },
      ...form(tr('Connect a folder'), help, tr('Continue'), [
      choice(tr('Connect a folder'), initial.value, options),
    ]) }, async ({ action }) => {
      if (action === 'cancel') return libraryPage();
      const option = providers.options.find(row => row.value === action);
      if (!option) throw Error('invalid-setting');
      const editor = await providers.open(option.value);
      /** @param {Values} [draft] @param {string} [message] @returns {Page} */
      function edit(draft = {}, message) {
        const submit = tr('Check access and connect read-only');
        const inputs = editor.fields.map(field => field.kind === 'secret' ? field :
          { ...field, defaultValue: draft[field.id] ?? field.defaultValue });
        const simple = inputs.every(field => !field.visibleWhen && !field.conditions && field.id !== 'action');
        const fields = simple ? [choice(tr('Action'), 'save', [
          { value: 'save', label: submit }, { value: 'back', label: tr('Back to folder types') },
        ]), ...inputs.map(field => ({ ...field, visibleWhen: { fieldId: 'action', equals: 'save' } }))] : inputs;
        return stage(1)({ formButtons: simple, ...form(option?.label || tr('Connect a folder'),
          [message, help].filter(Boolean).join('\n'), submit, fields) }, async (values, next) => {
          if (simple && values.action === 'back') return connectFolder(next);
          if (simple && values.action !== 'save') throw Error('invalid-setting');
          let root;
          try { root = await editor.save(values, next); }
          catch (error) {
            if (next.aborted || status(error) === 401) throw error;
            if (error instanceof Error && error.message === 'configuration-changed') {
              const rows = await read(drives, next);
              noMounts = !Array.isArray(rows) || !rows.length;
              return libraryPage(tr('This connection has changed. Check the saved folders before continuing.'));
            }
            const safe = Object.fromEntries(editor.fields.filter(field => field.kind !== 'secret').map(field => [field.id, values[field.id]]));
            return edit(safe, editor.problem?.(error) ?? tr('The server cannot read this folder. Check the mount and permissions.'));
          }
          noMounts = false;
          return browse([root], next);
        });
      }
      return edit();
    });
  }
  /** @param {AbortSignal} signal @returns {Promise<Page>} */
  async function saveLibraries(signal) {
    if (!authenticated) throw Error('unauthorized');
    const current = await identify(signal);
    if (current.Id !== info.Id || current.Version !== info.Version || current.StartupWizardCompleted !== true)
      throw Error('configuration-changed');
    for (const [index, item] of additions.entries()) {
      const failed = await checkPaths(item.paths, signal);
      if (failed) return addFolder(libraryDraft(item), index, item.paths.length, failed);
    }
    while (additions.length) {
      const item = additions[0];
      if (!item) break;
      const rows = await list(signal);
      if (rows.some(name => name.toLowerCase() === item.name.toLowerCase())) {
        existing = rows;
        return addFolder(libraryDraft(item), 0, item.paths.length, tr('A library with that name already exists.'));
      }
      const before = item.scan ? await scanTask(signal) : undefined;
      const previous = before && (before.LastExecutionResult?.EndTimeUtc ?? '');
      try { await request(item.url, { method: 'POST', signal, body: item.body }); }
      catch (error) { if (signal.aborted || status(error) === 401) throw error; }
      const review = await confirmLibrary(item, previous, signal);
      if (review) return review;
    }
    return created.size ? scanStatus(signal) : complete();
  }
  /** @param {ReturnType<typeof newLibrary>} item @param {string|undefined} previous
   * @param {AbortSignal} signal @param {boolean} [retry] @returns {Promise<Page|undefined>} */
  async function confirmLibrary(item, previous, signal, retry = false) {
    let rows;
    try {
      if (retry) {
        const current = await identify(signal);
        if (current.Id !== info.Id || current.Version !== info.Version || current.StartupWizardCompleted !== true)
          throw Error('configuration-changed');
      }
      rows = await folders(signal);
    } catch (error) {
      if (signal.aborted || status(error) === 401) throw error;
      return checkSaved(async next => await confirmLibrary(item, previous, next, true)
        ?? (additions.length ? libraryPage() : scanStatus(next)), error instanceof Error && error.message === 'configuration-changed');
    }
    if (additions[0] !== item) throw Error('configuration-changed');
    existing = rows.map(row => row.Name);
    if (!matchesSavedLibrary(rows, item))
      return conflictingDraft() ?? libraryPage(tr('This connection has changed. Check the saved folders before continuing.'));
    additions.shift();
    created.set(item.name, { scan: item.scan, previous });
  }
  /** @type {Map<string,{scan:boolean,previous?:string|undefined}>} */
  const created = new Map();
  /** @param {AbortSignal} signal */
  async function scanTask(signal) {
    try {
      const tasks = await read('ScheduledTasks', signal);
      if (!Array.isArray(tasks)) return;
      /** @type {{State?:string,LastExecutionResult?:{EndTimeUtc?:string,Status?:string}}|undefined} */
      const task = tasks.find(row => row?.Key === 'RefreshLibrary');
      return task;
    } catch (error) {
      if (signal.aborted || status(error) === 401) throw error;
    }
  }
  /** @param {AbortSignal} signal @returns {Promise<Page>} */
  async function scanStatus(signal) {
    const messages = [];
    try {
      const current = await folders(signal);
      const task = [...created.values()].some(entry => entry.scan) ? await scanTask(signal) : undefined;
      for (const [name, { scan, previous }] of created) {
        const row = current.find(folder => folder.Name === name);
        const state = row?.RefreshStatus;
        const summary = [name];
        const result = task?.LastExecutionResult;
        // A folder may already contain playable items while the server is still
        // indexing. Do not attribute a previous scan's result to a new library.
        if (!scan) summary.push(tr('Automatic scan off'));
        else if (state === 'Active' || state === 'Queued' || task?.State === 'Running' || task?.State === 'Cancelling')
          summary.push(tr('Scan status') + ' · ' + tr(state === 'Queued' ? 'Queued' : 'Running'));
        else if (task?.State === 'Idle' && previous !== undefined && result?.EndTimeUtc && result.EndTimeUtc !== previous)
          summary.push(result.Status === 'Completed' ? tr('Scan complete')
            : tr('Scan interrupted. Check the library and run the scan again after signing in.'));
        else summary.push(tr('Library scan requested.'));
        if (row?.ItemId) {
          // IsFolder is a response property. The Items API takes a filter
          // to exclude the physical directory from a recursive result.
          const query = new URLSearchParams({ ParentId: row.ItemId, Recursive: 'true', Filters: 'IsNotFolder',
            Limit: '1', EnableTotalRecordCount: 'true' });
          const count = (await read('Items?' + query, signal))?.TotalRecordCount;
          if (!Number.isSafeInteger(count) || count < 0) throw Error('response');
          summary.push(count ? tr('Media found') + ' · ' + String(count) : tr('No media found yet.'));
        }
        messages.push(summary.join(' · '));
      }
    } catch (error) {
      if (signal.aborted) throw error;
      messages.push(tr('Libraries saved. Check scan status after signing in.'));
    }
    return step({ choiceButtons: true, ...form(tr('Server setup complete'), messages.join('\n'), tr('Continue'), [
      choice(tr('Action'), 'signin', [
        { value: 'signin', label: tr('Continue to sign in') },
        { value: 'refresh', label: tr('Check scan status') },
      ]),
    ]) }, async ({ action }, next) => {
      if (action === 'refresh') return scanStatus(next);
      if (action !== 'signin') throw Error('invalid-setting');
      return { title: tr('Server setup complete'), returnToSignIn: true };
    });
  }
  return preferences();
}
