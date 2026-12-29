// @ts-check
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminState} SourceAdminState */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceSession} SourceSession */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaOption} UiSchemaOption */
import { isUiFieldEnabled, isUiFieldVisible } from '../../plugin-sdk/src/ui-values.ts';
import { adminPathKind } from '../../plugin-sdk/src/admin-paths.ts';
import { localize } from '../localize.mjs';
import { atLeast } from '../presentation.mjs';
import { adminFeed, adminOperations, settingsPages } from '../media-browser-admin.mjs';
import { directoryValidator } from '../media-browser-libraries.mjs';
import { serverPaths } from '../media-browser-paths.mjs';
import sharedLabels from '../media-browser-labels.mjs';
import adminLabels from './admin-labels.mjs';
import { readTranscoding, saveTranscoding, videoOptions } from './transcoding.mjs';
import { encoderLinks, encoderOwner, openEncoder } from './encoder-pages.mjs';
import { json } from '../media-browser-values.mjs';
import { channelAdministration, channelDirectory } from '../media-browser-channels.mjs';
import { inlineNetwork } from './network-admin.mjs';
import { serverPackages } from './packages.mjs';
import { applyEdits, display, needsPremiere, record, rows, translateEditor } from './generic-edit.mjs';

// The dashboard subscribes to Sessions. SessionEvents targets one remote
// player. Omit the dashboard's final IsPlaying filter for the full list.
export const embyAdminFeeds = {
  sessions: adminFeed('Sessions', '0,1500,0,true'),
  tasks: adminFeed('ScheduledTasksInfo', '0,1000'),
  activity: adminFeed('ActivityLogEntry', '0,1500'),
  libraries: { event: 'RefreshProgress' },
  extensions: { ...adminFeed('ActivityLogEntry', '0,1500'),
    additionalEvents: ['PackageInstallationCompleted', 'PackageUninstalled'] },
};

/** @typedef {import('./generic-edit.mjs').EditForm} EditForm */
/** @typedef {import('./generic-edit.mjs').WireObject} WireObject */

/** @typedef {(path: string, init?: RequestInit) => Promise<Response>} Request */
/** @typedef {{ key: string; label: string } & ( { kind: 'tone' } | { kind: 'codec'; id: string } | { kind: 'plugin'; id: string; owner: string; parent: string } )} Page */
/** @typedef {Extract<Page, { kind: 'plugin' }>} PluginPage */
/** @typedef {{ page: Page; form: EditForm; type: string; stage?: WireObject; save?: string; etag?: string; state: SourceAdminState }} Editor */

const tonePath = 'Encoding/FullToneMapOptions';
const codecList = 'Encoding/CodecInformation/Video';
const pageIdPattern = /^[a-z\d][a-z\d_.: -]{0,191}$/i;
const ownerPattern = /^(?:[\da-f]{32}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;

/** @param {unknown} error */
function status(error) {
  return error instanceof Error && 'status' in error ? error.status : undefined;
}
/** @param {unknown} error */
function unavailable(error) {
  return [404, 405, 500, 501, 503].some(code => code === status(error));
}

/** @param {Request} request @param {string} userId @param {string} serverId */
export async function currentAdmin(request, userId, serverId) {
  const user = await json(await request('Users/' + encodeURIComponent(userId)));
  return !!serverId && record(user) && user.Id === userId && user.ServerId === serverId &&
    record(user.Policy) && user.Policy.IsAdministrator === true && user.Policy.IsDisabled !== true;
}

/** @param {WireObject} row @param {PluginPage} [parent] @returns {PluginPage | undefined} */
function pluginPage(row, parent) {
  if (typeof row.PluginId !== 'string' || !ownerPattern.test(row.PluginId) ||
    parent && parent.owner !== row.PluginId.toLowerCase()) return;
  if (typeof row.Href !== 'string' || row.Href.length > 1024 || !/^\/?genericui\?[^#]+$/i.test(row.Href)) return;
  const query = new URLSearchParams(row.Href.slice(row.Href.indexOf('?') + 1));
  const id = query.get('PageId');
  if (!id || !pageIdPattern.test(id) || [...query.keys()].length !== 1 || row.PageId !== undefined && row.PageId !== id) return;
  const owner = row.PluginId.toLowerCase();
  return { kind: 'plugin', key: 'ui:' + owner + ':' + id, id, owner, parent: parent?.parent ?? id,
    label: display(row.DisplayName, display(row.Name, id)) };
}
/** @param {WireObject} row @returns {Page | undefined} */
function codecPage(row) {
  if (row.SupportsParameters !== true || typeof row.Id !== 'string' || !pageIdPattern.test(row.Id)) return;
  return { kind: 'codec', key: 'codec:' + row.Id, id: row.Id, label: display(row.Name, row.Id) };
}
/** @param {Exclude<Page, PluginPage>} page */
function pathFor(page) {
  return page.kind === 'tone' ? tonePath : 'Encoding/CodecParameters?' + new URLSearchParams({ CodecId: page.id, ParameterContext: 'Playback' });
}
/** @param {string} title @param {string} message @param {UiSchemaOption[]} pages @returns {SourceAdminState} */
function notice(title, message, pages = []) {
  return { schema: { version: 1, sections: [{ id: 'settings', title, fields: [
    { id: '@availability', kind: 'status-card', label: title, description: message },
  ] }] }, pages, values: {}, editableFields: [], baselineSnapshot: {} };
}
/** @param {WireObject} stage @param {string} id */
function hasCommand(stage, id) {
  return rows(stage.Commands ?? [], 64).some(c => c.CommandId === id && c.CommandType === id && c.IsVisible === true && c.IsEnabled === true);
}
/** @param {Iterable<Page>} pages */
function options(pages) {
  return Array.from(pages, page => ({ value: page.key, label: page.label }));
}

/** @param {unknown} version */
export function accountHistory(version) {
  return { tracks: atLeast(version, '4.7.0.33'), search: atLeast(version, '4.10.0.5') };
}

/** @typedef {Required<Pick<SourceSession, 'loadAdminState' | 'previewAdminState' | 'saveAdminState' | 'performAdminAction' | 'browseAdminDirectory' | 'readAdminImage'>> & { dispose(): Promise<void> }} Admin */
/** @param {Request} request @param {string} userId @param {string} serverId @param {string} locale @param {string} root @param {string} [deviceId] @returns {Admin} */
export function embyAdmin(request, userId, serverId, locale, root, deviceId) {
  async function readVersion() {
    const info = await json(await request('System/Info/Public', { cache: 'no-store' }));
    if (!record(info) || info.Id !== serverId) throw new Error('unauthorized');
    return info.Version;
  }
  // The account form requests history and copy controls together. Share only
  // the in-flight check so an action always verifies the current server.
  /** @type {ReturnType<typeof readVersion> | undefined} */
  let reading;
  function version() {
    return reading ??= readVersion().finally(() => { reading = undefined; });
  }
  const validateDirectory = directoryValidator(request, 'ValidateWriteable');
  const paths = serverPaths(request, true);
  let legacyVideo = true;
  /** @type {string | undefined} */
  let encoderPlugin;
  /** @type {Awaited<ReturnType<typeof openEncoder>> | undefined} */
  let encoder;
  let nextEncoderPage = 0;
  /** @type {Map<string, () => ReturnType<typeof openEncoder>>} */
  const encoderPages = new Map();
  /** @param {() => ReturnType<typeof openEncoder>} open */
  function encoderPage(open) {
    const key = 'encoder-child:' + ++nextEncoderPage;
    encoderPages.set(key, open);
    return key;
  }
  // Counts report zero for ItemCount even in a populated library and ignore IsFavorite.
  const shared = adminOperations(request, root, { currentUser: userId, deviceId, deviceNames: 'options', activityMode: 'user', orderField: 'Shuffle',
    storageInfo: false, categoryCountsOnly: true, inlineNetwork, labels: adminLabels, minimumPadding: -900,
    validateDirectory, paths, packages: { channels: serverPackages(request, root) },
    shortLibraryLanguages: true, access: { subfolders: true, reportedIds: true },
    async accessibleCaptions() { return atLeast(await version(), '4.8.0.67'); },
    async recordingFolders() {
      return atLeast(await version(), '4.8.0.58') ? json(await request('LiveTV/AvailableRecordingOptions', { cache: 'no-store' })) : undefined;
    },
    policy: { dayGroups: false, resetProviders: false, restrictAdminLogin: true, separateSubtitleGrants: true,
      unrated: ['Book', 'Game', 'ChannelContent', 'LiveTvChannel', 'Movie', 'Music', 'Trailer', 'Series'] },
    linePages: true, queryLogs: true, wakeTrigger: true, backups: 'none', postDeletes: true, initialPassword: false,
    listingCatalog: true, mapChannels: false, metadataFormat: 'linked', tunerDefaults: true, legacyDiscovery: true,
    channelManagement: tr => channelAdministration(request, userId, serverId, tr),
    async history() { return accountHistory(await version()); },
    async copyAccounts() {
      // Older servers dispatch CopyDataOptions as a user ID and return 500.
      return atLeast(await version(), '4.10.0.40');
    },
    accountTemplate: {
      path: 'Users/New', password: false,
      async legacyOptions() {
        const release = await version();
        // Emby Web's getCopyUserDataOptions predates copying between existing accounts.
        if (atLeast(release, '4.10.0.23')) return;
        const options = ['userpolicy', 'userconfiguration'];
        if (atLeast(release, '4.9.0.41')) options.push('userdata');
        return options;
      },
    },
    encodingPages: (settings, translate) => {
      // 4.11 keeps the named encoding document but replaces the legacy
      // hardware endpoints with pages advertised by the server.
      const editors = options(Array.from(pages.values()).filter(page => page.kind === 'plugin' && page.parent === page.id &&
        /(?:^|:)(?:transcoding|videoprocessing|encoding|hardwareacceleration|subtitleprocessing|tonemapping)/i.test(page.id)));
      if (encoderPlugin) editors.unshift(...encoderLinks(translate));
      else if (legacyVideo && Object.hasOwn(settings, 'HardwareAccelerationMode')) {
        editors.unshift({ value: videoOptions, label: translate('Video transcoding') });
      }
      return editors;
    },
    encodingFields: [
      { id: 'TranscodingTempPath', label: 'Transcoding temp path', kind: 'directory-picker' },
      { id: 'EnableThrottling', label: 'Enable throttling', kind: 'switch' },
      { id: 'DownMixAudioBoost', label: 'Downmix audio boost', kind: 'number', required: true, min: 0.5, max: 3, step: 0.1 },
      { id: 'EnableSubtitleExtraction', label: 'Enable subtitle extraction', kind: 'switch' },
      { id: 'EnableHevcEncoding', label: 'Allow HEVC encoding', labelKey: 'server:setting_AllowHevcEncoding', kind: 'switch' },
    ],
  });
  const sharedPages = () => settingsPages(clientLocale).filter(page => ['system', 'migration-inventory', 'counts', 'activity', 'logs', 'users', 'libraries', 'sessions', 'devices', 'keys', 'tasks', 'plugins', 'server', 'encoding', 'network', 'LiveTv', 'Branding'].includes(page.value));
  /** @type {SourceAdminState | undefined} */
  let settings;
  /** @type {Awaited<ReturnType<typeof readTranscoding>> | undefined} */
  let video;
  const readVideo = () => readTranscoding(request, json, serverId, localize({ ...sharedLabels, ...adminLabels }, clientLocale));
  let clientLocale = /^[a-z\d-]{1,48}$/i.test(locale) ? locale : 'en-US';
  let tr = localize(adminLabels, clientLocale);
  const pages = /** @type {Map<string, Page>} */ (new Map());
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let revision = 0, /** @type {Editor | undefined} */ current;
  let queue = /** @type {Promise<void>} */ (Promise.resolve());
  /** @template T @param {() => Promise<T>} fn */
  function serialized(fn) {
    const run = queue.then(fn);
    queue = run.then(() => {}, () => {});
    return run;
  }
  async function authorize() {
    if (!await currentAdmin(request, userId, serverId)) throw new Error('forbidden');
  }
  /** @param {string} path */
  const get = async path => json(await request(path));
  const menu = async () => rows(await get('web/ConfigurationPages?' + new URLSearchParams({
    PageType: 'PluginConfiguration', UserId: userId, EnableInUserMenu: 'false',
  })));
  /** @param {'plugin' | 'codec'} kind */
  async function advertised(kind) {
    const items = kind === 'plugin' ? await menu() : rows(await get(codecList));
    if (kind === 'plugin') encoderPlugin = encoderOwner(items);
    const list = /** @type {Map<string, Page>} */ (new Map());
    for (const item of items) {
      const page = kind === 'plugin' ? pluginPage(item) : codecPage(item);
      if (page) list.set(page.key, page);
    }
    return list;
  }
  async function index() {
    encoderPlugin = undefined;
    const tone = /** @type {Page} */ ({ key: 'tone-mapping', kind: 'tone', label: tr('Tone mapping') });
    const available = /** @type {Map<string, Page>} */ (new Map());
    const messages = /** @type {string[]} */ ([]);
    let codecEndpoint = true;
    for (const kind of /** @type {const} */ (['plugin', 'codec'])) {
      if (kind === 'codec' && encoderPlugin) break;
      try {
        const list = await advertised(kind);
        for (const [k, p] of list) available.set(k, p);
        if (!list.size) messages.push(kind === 'plugin' ? tr('No declarative plugin pages advertised.') : tr('No configurable video codecs advertised.'));
      } catch (e) {
        if (!unavailable(e)) throw e;
        if (kind === 'codec' && (status(e) === 404 || status(e) === 405 || status(e) === 501)) codecEndpoint = false;
        messages.push(kind === 'plugin' ? tr('Plugin page discovery is unavailable.') : tr('Codec discovery is unavailable.'));
      }
    }
    if (!encoderPlugin) try {
      const container = await get(tonePath);
      if (record(container) && record(container.EditorRoot)) available.set(tone.key, tone);
    } catch (e) {
      if (!unavailable(e)) throw e;
      if (status(e) === 500 || status(e) === 503) available.set(tone.key, tone);
      messages.push(tr('Tone mapping is unavailable on this server at present.'));
    }
    pages.clear();
    legacyVideo = !encoderPlugin && (codecEndpoint || available.has(tone.key));
    for (const [key, page] of available) pages.set(key, page);
    return notice(tr('Server settings'), messages.join(' ') || tr('Choose a settings page.'),
      [...options(available.values()), ...(encoderPlugin ? encoderLinks(tr) : []), ...sharedPages()]);
  }
  /** @param {string} id */
  async function view(id) {
    const stage = await get('UI/View?' + new URLSearchParams({ PageId: id, ClientLocale: clientLocale }));
    if (!record(stage) || stage.PageId !== id || typeof stage.ViewId !== 'string' || stage.RedirectViewUrl) throw new Error('response');
    return stage;
  }
  /** @param {WireObject} stage @param {PluginPage} page */
  function tabs(stage, page) {
    return rows(stage.TabPageInfos ?? [], 128).flatMap(row => {
      const tab = pluginPage(row, page);
      return tab && tab.id !== page.id ? [tab] : [];
    });
  }
  /** @param {Page} page */
  async function checkAdvertisement(page) {
    if (page.kind === 'tone') return;
    const list = await advertised(page.kind);
    if (list.has(page.key)) return;
    if (page.kind === 'plugin' && page.parent !== page.id &&
      list.has('ui:' + page.owner + ':' + page.parent) &&
      tabs(await view(page.parent), page).some(tab => tab.key === page.key)) return;
    throw new Error('configuration-changed');
  }
  /** @param {Page} page @returns {Promise<Editor>} */
  async function readEditor(page) {
    await checkAdvertisement(page);
    /** @type {WireObject | undefined} */
    let stage;
    let container, etag;
    if (page.kind === 'plugin') {
      stage = await view(page.id);
      if (!['RegularPage', 'Dialog'].includes(String(stage.ViewType)) ||
        stage.PluginId != null && String(stage.PluginId).toLowerCase() !== page.owner) throw new Error('unsupported');
      container = stage.EditObjectContainer;
    } else {
      const response = await request(pathFor(page));
      etag = response.headers.get('ETag') ?? undefined;
      container = await json(response);
    }
    if (!record(container)) throw new Error('unsupported');
    const paid = needsPremiere(container);
    let premiere = false;
    if (paid) {
      try {
        // Only this boolean is consumed. The security response may also contain a license key.
        const info = await get('Plugins/SecurityInfo');
        premiere = record(info) && info.IsMBSupporter === true;
      } catch (error) { if (!unavailable(error)) throw error; }
    }
    const save = !stage ? 'encoding' : stage.ViewType === 'RegularPage' && hasCommand(stage, 'PageSave') ? 'PageSave' :
      stage.ViewType === 'Dialog' && hasCommand(stage, 'DialogOk') ? 'DialogOk' : undefined;
    const form = translateEditor(container, !!save, premiere, stage?.ViewType === 'RegularPage', tr);
    const actions = form.fields.filter(f => form.commands.has(f.id));
    if (stage?.ViewType === 'Dialog' && hasCommand(stage, 'DialogCancel')) {
      actions.push({ id: '@cancel', kind: 'danger-action', label: tr('Close server dialog'), confirmMessage: tr('Close this dialog without saving?') });
      form.commands.set('@cancel', { id: 'DialogCancel', itemId: null });
    }
    const fields = form.fields.filter(f => !form.commands.has(f.id));
    const root = /** @type {WireObject} */ (container.EditorRoot);
    if (paid && !premiere) fields.unshift({ id: '@premiere', kind: 'status-card', label: 'Emby Premiere',
      description: tr('Settings marked by the server require an active Premiere subscription.') });
    if (!fields.length && !actions.length) fields.push({ id: '@empty', kind: 'status-card', label: page.label, description: tr('No editable controls are available.') });
    const children = stage && page.kind === 'plugin' ? tabs(stage, page) : [];
    for (const child of children) if (!pages.has(child.key)) pages.set(child.key, child);
    const title = display(stage?.Caption, display(root.DisplayName, page.label));
    const state = /** @type {SourceAdminState} */ ({ schema: { version: 1, sections: [
      ...(fields.length ? [{ id: 'settings', title, fields }] : []),
      ...(actions.length ? [{ id: 'commands', title: tr('Server commands'), fields: actions }] : []),
    ] }, pages: options(children), values: form.values, editableFields: [...form.editable], baselineSnapshot: {} });
    return { page, form, type: String(container.TypeName ?? ''), save, stage, etag, state };
  }
  /** @param {SourceAdminState} state @param {Editor} [editor] @param {boolean} [sharedPage]
   * @param {Awaited<ReturnType<typeof readTranscoding>>} [transcoding]
   * @param {Awaited<ReturnType<typeof openEncoder>>} [controller] @returns {SourceAdminState} */
  function publish(state, editor, sharedPage = false, transcoding, controller) {
    current = editor;
    encoder = controller;
    video = transcoding;
    settings = sharedPage ? state : undefined;
    paths.clear();
    // RPC transports copy their results. Ensure in-process callers also receive a detached view.
    return JSON.parse(JSON.stringify({ ...state, baselineSnapshot: { revision: sessionId + '/' + ++revision } }));
  }
  /** @param {Readonly<WireObject>} [snapshot] */
  function baseline(snapshot) {
    if (!current || snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
    return current;
  }
  /** @param {Readonly<WireObject>} [snapshot] */
  async function settingsBaseline(snapshot) {
    if (!settings || snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
    await authorize();
    return settings;
  }
  /** @param {Editor} prior */
  async function latestFor(prior) {
    await authorize();
    const latest = await readEditor(prior.page);
    if (latest.type !== prior.type || latest.stage?.ViewId !== prior.stage?.ViewId ||
      latest.stage?.ViewType !== prior.stage?.ViewType || latest.save !== prior.save) throw new Error('configuration-changed');
    return latest;
  }
  /** @param {Editor} editor @param {string} id @param {string | null} itemId */
  async function command(editor, id, itemId) {
    if (editor.page.kind !== 'plugin') throw new Error('forbidden');
    const reply = await json(await request('UI/Command', { method: 'POST', body: JSON.stringify({
      PageId: editor.page.id, CommandId: id, Data: id === editor.save ? JSON.stringify(editor.form.object) : null,
      ItemId: itemId, ClientLocale: clientLocale,
    }) }));
    if (!record(reply) || reply.RedirectViewUrl || reply.PageId !== editor.page.id || typeof reply.ViewId !== 'string') throw new Error('response');
    if (reply.ErrorCode || reply.ErrorMessage || record(reply.ResponseStatus) && reply.ResponseStatus.ErrorCode) throw new Error('invalid-setting');
    return reply;
  }
  return {
    dispose: () => serialized(async () => {
      const close = encoder?.close;
      encoder = undefined;
      encoderPages.clear();
      current = settings = video = undefined;
      pages.clear();
      paths.clear();
      revision++;
      await close?.();
    }),
    loadAdminState: (page, _presentation, uiLocale, formats, query) => serialized(async () => {
      await authorize();
      if (query !== undefined && page !== 'activity' && !page?.startsWith('activity:') && !channelDirectory(page)) throw Error('forbidden');
      if (uiLocale && clientLocale !== uiLocale && /^[a-z\d-]{1,48}$/i.test(uiLocale)) {
        clientLocale = uiLocale;
        tr = localize(adminLabels, clientLocale);
      }
      const child = page && encoderPages.get(page);
      if (encoder?.close) {
        const close = encoder.close;
        encoder = undefined;
        await close();
      }
      if (!child) encoderPages.clear();
      if (page === undefined) return publish(await index());
      if (child) {
        const view = await child();
        return publish(view.state, undefined, false, undefined, view);
      }
      const link = encoderPlugin && encoderLinks(tr).find(item => item.value === page);
      if (link && encoderPlugin) {
        try {
          const view = await openEncoder(request, menu, encoderPlugin, serverId, tr, page, encoderPage);
          return publish(view.state, undefined, false, undefined, view);
        } catch (error) {
          if (!unavailable(error) && !(error instanceof Error && error.message === 'unsupported')) throw error;
          return publish(notice(link.label, tr('This editor is unavailable on the current server.')));
        }
      }
      if (page === videoOptions) {
        if (!legacyVideo) throw Error('forbidden');
        try {
          const view = await readVideo();
          return publish(view.state, undefined, false, view);
        } catch (error) {
          if (!unavailable(error)) throw error;
          return publish(notice(tr('Video transcoding'), tr('This editor is unavailable on the current server.')));
        }
      }
      if (sharedPages().some(item => item.value === page) || page === 'live-sources' || page.startsWith('log:') || page.startsWith('activity:')
        || page === 'installed' || page === 'packages' || page.startsWith('package:')
        || channelDirectory(page) || page.startsWith('live-station:')
        || page.startsWith('counts:') || page === 'live-discover' || page.startsWith('live-lineup:') || page.startsWith('user:')
        || page.startsWith('user-copy:') || page.startsWith('user-template:') || page.startsWith('device:')
        || page === 'provider-defaults' || page.startsWith('provider-defaults:')
        || page.startsWith('task:') || page.startsWith('library:') || page.startsWith('metadata:')) {
        const state = await shared.loadAdminState(page, undefined, clientLocale, formats, query);
        return publish(state, undefined, true);
      }
      const target = pages.get(page);
      if (!target) throw new Error('forbidden');
      try {
        const editor = await readEditor(target);
        return publish(editor.state, editor);
      } catch (error) {
        if (!unavailable(error) && !(error instanceof Error && error.message === 'unsupported')) throw error;
        return publish(notice(target.label, tr('This editor is unavailable on the current server.')));
      }
    }),
    previewAdminState: (selection, snapshot) => serialized(async () => {
      if (snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
      if (!encoder?.preview) throw new Error('forbidden');
      await authorize();
      const state = await encoder.preview(selection);
      return publish(state, undefined, false, undefined, { ...encoder, state });
    }),
    saveAdminState: (changes, snapshot) => serialized(async () => {
      if (encoder) {
        if (snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
        if (!encoder.save) throw new Error('forbidden');
        await authorize();
        const view = encoder;
        const state = await encoder.save(changes, () => { encoder = undefined; });
        if (state.pages) {
          const currentKeys = new Set(state.pages.map(link => link.value));
          for (const key of encoderPages.keys()) if (!currentKeys.has(key)) encoderPages.delete(key);
        }
        return publish(state, undefined, false, undefined, { ...view, state });
      }
      if (video) {
        if (snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
        await authorize();
        const view = await saveTranscoding(video, await readVideo(), changes, request, readVideo, () => { video = undefined; });
        return publish(view.state, undefined, false, view);
      }
      if (settings) {
        const state = await settingsBaseline(snapshot);
        for (const [id, value] of Object.entries(changes)) {
          if (value && value !== state.values[id] && state.schema.sections.some(section => section.fields.some(field =>
            field.id === id && adminPathKind(field) && !paths.allows(field, value)))) {
            throw new Error('forbidden');
          }
        }
        return publish(await shared.saveAdminState(changes, state.baselineSnapshot), undefined, true);
      }
      const prior = baseline(snapshot), editor = await latestFor(prior);
      if (!record(changes) || !editor.save) throw new Error('forbidden');
      for (const [id, value] of Object.entries(changes)) {
        const field = editor.form.fields.find(f => f.id === id);
        if (field && adminPathKind(field) && value && value !== editor.form.values[id] &&
          !paths.allows(field, value)) throw new Error('forbidden');
      }
      applyEdits(prior.form, editor.form, changes);
      if (!Object.keys(changes).length) return publish(editor.state, editor);
      for (const field of editor.form.fields) {
        const path = changes[field.id];
        if (typeof path === 'string' && path && path !== prior.form.values[field.id]) {
          if (field.kind === 'directory-picker') await validateDirectory(path, false);
          if (field.kind === 'file-picker') await paths.validateFile(field, path);
        }
      }
      current = undefined;
      if (editor.page.kind === 'plugin') {
        const next = await command(editor, editor.save, null);
        if (editor.save === 'DialogOk' && next.ViewId === editor.stage?.ViewId) throw new Error('invalid-setting');
      } else {
        const headers = editor.etag && !editor.etag.startsWith('W/') ? { 'If-Match': editor.etag } : undefined;
        await request(pathFor(editor.page), { method: 'POST', headers, body: JSON.stringify(editor.form.object) });
      }
      const refreshed = await readEditor(editor.page);
      if (refreshed.type === editor.type && refreshed.stage?.ViewId === editor.stage?.ViewId &&
        Object.entries(changes).some(([id, value]) => JSON.stringify(refreshed.form.values[id]) !== JSON.stringify(value))) {
        throw new Error('configuration-changed');
      }
      return publish(refreshed.state, refreshed);
    }),
    readAdminImage: async (snapshot, field) => {
      const state = await settingsBaseline(snapshot);
      const image = await shared.readAdminImage(state.baselineSnapshot, field);
      if (settings !== state) throw new Error('configuration-changed');
      return image;
    },
    performAdminAction: (id, values, snapshot) => serialized(async () => {
      if (encoder) {
        if (snapshot?.revision !== sessionId + '/' + revision) throw new Error('configuration-changed');
        if (!encoder.act) throw new Error('forbidden');
        await authorize();
        return encoder.act(id, { ...values }, () => { encoder = undefined; });
      }
      if (settings) {
        const state = await settingsBaseline(snapshot);
        const section = state.schema.sections.find(group => group.fields.some(field => field.id === id && field.kind === 'danger-action'));
        const draft = { ...state.values, ...values };
        if (!section || section.fields.some(field => adminPathKind(field)
          && (isUiFieldVisible(field, draft) ? !paths.allows(field, values[field.id]) : Object.hasOwn(values, field.id)))) {
          throw new Error('forbidden');
        }
        settings = undefined;
        return shared.performAdminAction(id, values, state.baselineSnapshot);
      }
      const prior = baseline(snapshot);
      if (!record(values) || Object.keys(values).length || !prior.form.commands.has(id)) throw new Error('forbidden');
      const editor = await latestFor(prior), action = editor.form.commands.get(id);
      /** @param {Editor} e */
      const allowed = e => {
        const f = e.form.fields.find(f => f.id === id);
        return id === '@cancel' || !!f && isUiFieldVisible(f, e.form.values) && isUiFieldEnabled(f, e.form.values);
      };
      if (!action || !allowed(prior) || !allowed(editor)) throw new Error('forbidden');
      current = undefined;
      await command(editor, action.id, action.itemId);
      return { outcome: 'completed', message: action.id === 'DialogCancel' ? tr('Dialog closed.') : tr('Settings opened.') };
    }),
    browseAdminDirectory: (snapshot, id, parent) => serialized(async () => {
      if (settings) {
        const state = await settingsBaseline(snapshot);
        const section = state.schema.sections.find(group => group.fields.some(field => field.id === id));
        const field = section?.fields.find(field => field.id === id);
        if (!field || !adminPathKind(field) || !(state.editableFields?.includes(id)
          || section?.fields.some(field => field.kind === 'danger-action'))) throw new Error('forbidden');
        return paths.list(field, parent);
      }
      const prior = baseline(snapshot);
      const editor = await latestFor(prior), field = editor.form.fields.find(f => f.id === id);
      if (!field || !prior.form.editable.has(id) || !editor.form.editable.has(id) || !adminPathKind(field) ||
        prior.form.fields.find(item => item.id === id)?.kind !== field.kind ||
        !isUiFieldVisible(field, editor.form.values) || !isUiFieldEnabled(field, editor.form.values)) throw new Error('forbidden');
      return paths.list(field, parent);
    }),
  };
}
