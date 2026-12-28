// @ts-check
import { localeChoices } from './media-browser-locales.mjs';
import { atLeast } from './presentation.mjs';
import { libraryTypes, newLibrary } from './media-browser-libraries.mjs';

/** @typedef {import('./media-browser-access.mjs').Page} Page */
/** @typedef {import('./media-browser-access.mjs').Field} Field */
/** @typedef {import('./media-browser-access.mjs').Info} Info */
/** @typedef {import('./media-browser-access.mjs').Flow['submit']} Submit */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */
/** @typedef {{ field: Field, approval: string, preserved: string, resume: string, start(direction:string, serverId:string, username:string,
 *   password:string, signal:AbortSignal):Promise<Page> }} ImportChoice */
/** @typedef {{ request: import('./media-browser-admin.mjs').AdminRequest, info: Info,
 *   imports?: ImportChoice,
 *   family: import('./media-browser-access.mjs').Family, tr: ReturnType<typeof import('./localize.mjs').localize>, target: string,
 *   step(page: Page, submit: Submit): Page, choice: typeof import('./media-browser-access.mjs').choice,
 *   form: typeof import('./media-browser-access.mjs').form, verify(signal: AbortSignal): Promise<void> }} Setup */

/** @param {unknown} error */
function status(error) { return /** @type {{status?: number}} */ (error)?.status; }

/** @param {Setup} setup @param {AbortSignal | undefined} signal @returns {Promise<Page>} */
export async function setupServer({ request, info, family, tr, target, step, choice, form, verify, imports }, signal) {
  const emby = family === 'emby', own = family === 'mediamanager';
  const upnp = emby || (family === 'jellyfin' && !atLeast(info.Version, '10.11'));
  const configPath = 'Startup/Configuration', libraries = 'Library/VirtualFolders';
  const drives = 'Environment/Drives' + (own ? '?purpose=library' : '');
  let noMounts = false;
  const labels = [tr('Server settings'), tr('Media libraries'), tr('Set up administrator')];
  /** @param {number} current @returns {Setup['step']} */
  function stage(current) {
    return (page, submit) => step({ ...page, progress: current === 2 && importing()
      ? { labels: labels.filter((_, index) => index !== 1), current: 1 } : { labels: [...labels], current } }, submit);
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
  const original = before.data;
  /** @type {Field[]} */
  const fields = [];
  if (own && imports) fields.push(imports.field);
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
  const enabled = { fieldId: 'network', equals: true };
  if (!emby) fields.push({ id: 'remote', kind: 'switch', label: tr('Allow remote access'), defaultValue: false, visibleWhen: enabled });
  if (upnp) fields.push({ id: 'mapping', kind: 'switch', label: tr('Enable automatic port mapping'), defaultValue: false, visibleWhen: enabled });
  if (emby) fields.push({ id: 'terms', kind: 'switch', defaultValue: false, label: tr('I accept the Emby terms of use'),
    description: 'https://emby.media/terms\nhttps://emby.media/privacy' });
  if (own && imports) {
    for (const field of fields) if (field.id !== imports.field.id) {
      field.conditions = [{ fieldId: imports.field.id, effect: 'visible', operator: 'equal', value: 'empty' }];
    }
  }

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
  const importing = () => imports && typeof settings.initialLibrary === 'string' &&
    settings.initialLibrary !== 'empty' && imports.field.options?.some(o => o.value === settings.initialLibrary);
  /** @param {AbortSignal} signal */
  async function list(signal) {
    const data = await read(libraries + (emby ? '/Query' : ''), signal);
    const rows = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Name !== 'string')) throw Error('response');
    return rows.map(row => String(row.Name));
  }
  /** @param {string} [problem] @returns {Page} */
  function preferences(problem) {
    return stage(0)(form(tr('Set up server'), [target, problem].filter(Boolean).join('\n'), tr('Continue'),
      fields.map(field => ({ ...field, defaultValue: draft[field.id] ?? field.defaultValue }))), async (values, signal) => {
      draft = { ...draft, ...values };
      settings = values;
      if (emby && values.terms !== true) return preferences(tr('Review and accept the terms before continuing.'));
      existing = await list(signal);
      if (importing()) {
        await verify(signal);
        const user = await read('Startup/User', signal);
        if (typeof user?.Name !== 'string') throw Error('response');
        return review(user.Name);
      }
      if (own && !existing.length && !additions.length) {
        const roots = await read(drives, signal);
        if (!Array.isArray(roots)) throw Error('response');
        noMounts = roots.length === 0;
      } else noMounts = false;
      return libraryPage();
    });
  }
  const summary = () => [...existing, ...additions.map(entry => '+ ' + entry.name + ' · ' +
    tr(libraryTypes.find(type => type.value === entry.collectionType)?.label ?? entry.collectionType) + ' · ' + entry.path)].join('\n');
  /** @param {string} [message] @returns {Page} */
  function libraryPage(message) {
    const description = noMounts && !additions.length
      ? [message, tr('No media folders are mounted. Finish setup and sign in as administrator. In Storage connections, add a connection and a mount, then create a media library.')]
      : [message, summary() || tr('No media folders'), tr('New libraries will be created when you finish setup.')];
    return stage(1)(form(tr('Media libraries'), description.filter(Boolean).join('\n'), tr('Continue'), [
      choice(tr('Action'), 'account', [
        { value: 'account', label: tr('Set up administrator') },
        ...noMounts ? [] : [{ value: 'browse', label: tr('Browse server folders') }],
        { value: 'manual', label: tr('Enter a folder path') },
        ...additions.length ? [{ value: 'undo', label: tr('Remove last addition') }] : [],
        { value: 'settings', label: tr('Server settings') },
      ]),
    ]), async ({ action }, signal) => {
      if (action === 'settings') return preferences();
      if (action === 'manual') return addFolder();
      if (action === 'browse') return browse([], signal);
      if (action === 'undo') { additions.pop(); return libraryPage(); }
      if (action !== 'account') throw Error('invalid-setting');
      await verify(signal);
      const user = await read('Startup/User', signal);
      if (typeof user?.Name !== 'string') throw Error('response');
      return review(user.Name);
    });
  }
  /** @param {string[]} stack @param {AbortSignal} signal @returns {Promise<Page>} */
  async function browse(stack, signal) {
    const path = stack[stack.length - 1];
    const raw = !path ? await read(drives, signal) : emby
      ? await (await request('Environment/DirectoryContents', { method: 'POST', signal,
        body: JSON.stringify({ path, includeFiles: false, includeDirectories: true }) })).json()
      : await read('Environment/DirectoryContents?' + new URLSearchParams({ path, includeFiles: 'false', includeDirectories: 'true' }), signal);
    const rows = Array.isArray(raw) ? raw : raw?.Items;
    if (!Array.isArray(rows)) throw Error('response');
    const folders = rows.filter(row => ['Directory', 'NetworkShare'].includes(row?.Type)
      && typeof row.Path === 'string' && row.Path && row.Path.length <= 4096 && !stack.includes(row.Path));
    return stage(1)(form(tr('Browse server folders'), path || target, tr('Continue'), [
      choice(tr('Media folder'), path ? 'use' : folders.length ? '0' : 'cancel', [
        ...path ? [{ value: 'use', label: tr('Use this folder') }, { value: 'parent', label: tr('Parent folder') }] : [],
        ...folders.map((row, i) => ({ value: String(i), label: String(row.Name || row.Path) })),
        { value: 'cancel', label: tr('Back to libraries') },
      ]),
    ]), async ({ action }, next) => {
      if (action === 'cancel') return libraryPage();
      if (action === 'use' && path) return addFolder(path);
      if (action === 'parent' && path) return browse(stack.slice(0, -1), next);
      const selected = folders[Number(action)];
      if (!selected || String(Number(action)) !== action) throw Error('invalid-setting');
      return browse([...stack, selected.Path], next);
    });
  }
  /** @param {string} [path] @returns {Page} */
  function addFolder(path) {
    const when = { fieldId: 'action', equals: 'add' };
    return stage(1)(form(tr('Add a library'), path || target, tr('Continue'), [
      choice(tr('Action'), 'add', [{ value: 'add', label: tr('Add library') }, { value: 'cancel', label: tr('Back to libraries') }]),
      { id: 'libraryName', kind: 'text', label: tr('Library name'), required: true, visibleWhen: when },
      { id: 'collection', kind: 'select', label: tr('Content type'), required: true, defaultValue: 'movies', visibleWhen: when,
        options: libraryTypes.map(({ value, label }) => ({ value, label: tr(label) })) },
      ...path ? [] : [/** @type {Field} */ ({ id: 'libraryPath', kind: 'text', label: tr('Media folder'), required: true, visibleWhen: when })],
      { id: 'scanAfterCreate', kind: 'switch', label: tr('Scan after adding'), defaultValue: true, visibleWhen: when },
    ]), async values => {
      if (values.action === 'cancel') return libraryPage();
      const entry = newLibrary({ ...values, libraryPath: path || values.libraryPath });
      if ([...existing, ...additions.map(item => item.name)].some(name => name.toLowerCase() === entry.name.toLowerCase())) {
        return libraryPage(tr('A library with that name already exists.'));
      }
      additions.push(entry);
      return libraryPage();
    });
  }

  /** @param {string} originalName @param {string} [message] @param {boolean} [configured] @returns {Page} */
  function review(originalName, message, configured = false) {
    const details = fields.filter(f => f.id !== 'terms' && settings[f.id] !== undefined).map(field => {
      const value = settings[field.id];
      return field.label + ' · ' + (field.options?.find(option => option.value === value)?.label ??
        (typeof value === 'boolean' ? tr(value ? 'Enabled' : 'Disabled') : value));
    });
    const when = { fieldId: 'action', equals: 'finish' };
    const description = [message, target, ...details,
      importing() ? (existing.length || additions.length) && imports?.preserved : summary(), configured && originalName,
      !configured && importing() && imports?.approval,
      configured && importing() && imports?.resume,
      tr('Some changes may already be saved if setup is interrupted.')].filter(Boolean).join('\n');
    return stage(2)(form(tr('Review server setup'), description, tr('Continue'), [
      choice(tr('Action'), 'finish', [
        { value: 'finish', label: configured ? tr('Keep the existing administrator and finish') : tr('Create administrator and finish') },
        { value: 'back', label: tr(importing() ? 'Server settings' : 'Back to libraries') },
      ]),
      ...configured ? [] : /** @type {Field[]} */ ([
        { id: 'username', kind: 'text', label: tr('Username'), required: true, defaultValue: draftName ?? originalName, visibleWhen: when },
        { id: 'password', kind: 'secret', label: tr('New password'), required: true, visibleWhen: when },
        { id: 'confirm', kind: 'secret', label: tr('Repeat new password'), required: true, visibleWhen: when },
      ]),
    ]), async (values, signal) => {
      if (values.action === 'back') return importing() ? preferences() : libraryPage();
      if (values.action !== 'finish') throw Error('invalid-setting');
      if (!configured && typeof values.username === 'string') draftName = values.username;
      if (!configured && (typeof values.password !== 'string' || !values.password.trim() || values.password !== values.confirm)) {
        return review(originalName, tr('Enter the same non-empty password twice.'));
      }
      await verify(signal);
      const [current, user, rows] = await Promise.all([configuration(signal), read('Startup/User', signal), list(signal)]);
      if (current.tag !== before.tag || JSON.stringify(current.data) !== JSON.stringify(original) || user?.Name !== originalName
        || (importing() ? JSON.stringify(rows) !== JSON.stringify(existing)
          : additions.some(item => rows.some(name => name.toLowerCase() === item.name.toLowerCase())))) throw Error('configuration-changed');
      if (!configured) {
        if (typeof values.username !== 'string' || !values.username.trim()) throw Error('invalid-setting');
        try {
          await request('Startup/User', { method: 'POST', signal, body: JSON.stringify({ Name: values.username.trim(), Password: values.password }) });
        } catch (error) {
          if (status(error) === 403 && !emby) {
            await verify(signal);
            return review(originalName, tr('This administrator already has a password. It will not be changed.'), true);
          }
          throw error;
        }
      }
      if (!importing()) {
        const updated = { ...current.data };
        for (const field of fields) if (field.kind !== 'switch' && field.id !== 'initialLibrary') updated[field.id] = settings[field.id];
        await request(configPath, { method: 'POST', signal, body: JSON.stringify(updated),
          ...current.tag && { headers: { 'If-Match': current.tag } } });
        for (const item of additions) await request(item.url, { method: 'POST', signal, body: item.body });
        const network = { ...!emby && { EnableRemoteAccess: settings.remote === true },
          ...upnp && { EnableAutomaticPortMapping: settings.mapping === true } };
        if (settings.network === true) await request('Startup/RemoteAccess', { method: 'POST', signal, body: JSON.stringify(network) });
      }
      await request('Startup/Complete', { method: 'POST', signal });
      const result = await read('System/Info/Public', signal);
      if (result?.Id !== info.Id || (result?.StartupWizardCompleted !== true && !(emby && result?.StartupWizardCompleted == null))) {
        throw Error('response');
      }
      if (!configured && importing() && imports) {
        return imports.start(String(settings.initialLibrary), info.Id, String(values.username).trim(), String(values.password), signal);
      }
      return { title: tr('Server setup complete'), description: importing() && imports
        ? imports.resume : tr('Sign in with the administrator account.') };
    });
  }
  return preferences();
}
