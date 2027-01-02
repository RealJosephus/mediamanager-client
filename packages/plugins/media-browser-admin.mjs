// @ts-check
import { fieldValueIssue } from '../plugin-sdk/src/ui-values.ts';
import { localize, localTimestamp } from './localize.mjs';
import adminLabels from './media-browser-labels.mjs';
import { adminGuid, configurationPath } from './media-browser-controls.mjs';
import { readConfiguration, sameSetting, verifySettings, writeConfiguration } from './media-browser-configuration.mjs';
import { accountAdmin } from './media-browser-accounts.mjs';
import { accountChoices, accountField, accountValue } from './media-browser-user-choice.mjs';
import { policyInput, policyRecords, scheduleIntervals } from './media-browser-policy.mjs';
import { policyChoices, writePolicyChoice } from './media-browser-policy-choices.mjs';
import { accessChoices, checkAccessPolicies, verifyAccess, writeAccessChoice } from './media-browser-policy-access.mjs';
import { networkInput, networkRecords } from './media-browser-network.mjs';
import { checkResumeRange, serverInput, serverRecords } from './media-browser-server-lists.mjs';
import { accountLanguages, languageOrder, serverLanguages } from './media-browser-locales.mjs';
import { encoderInput, encoderValue } from './media-browser-encoding.mjs';
import { providerDefaults } from './media-browser-provider-defaults.mjs';
import { previewLink, previewPage, previewValue } from './media-browser-trickplay.mjs';
import { splashscreenAdmin } from './media-browser-branding.mjs';
import { connectedClients } from './media-browser-clients.mjs';
import { accessKeys } from './media-browser-keys.mjs';
import { logAdmin } from './media-browser-logs.mjs';
import { systemAdmin, systemPage } from './media-browser-system.mjs';
import { taskSchedule } from './media-browser-schedules.mjs';
import { directoryValidator, libraryAdmin } from './media-browser-libraries.mjs';
import { serverPaths } from './media-browser-paths.mjs';
import { metadataEditor } from './media-browser-metadata.mjs';
import { accountCopy } from './account-copy.mjs';
import { deletePrefix, lyricPrefix, managePrefix, subtitlePrefix } from './metadata-page.mjs';
import { liveSourceAdmin } from './media-browser-live.mjs';
import { guideDays, recordingChoices, recordingDefaults, recordingInput, selectRecordingFolder } from './media-browser-live-settings.mjs';
import { packageAdmin } from './media-browser-packages.mjs';
import { backupAdmin } from './media-browser-backups.mjs';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminFormats} AdminFormats */
/** @typedef {ReturnType<typeof localize> & {timestamp(value: unknown): string, number(value: number, options?: Intl.NumberFormatOptions): string, list(values: string[]): string}} Translate */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} AdminState */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} AdminField */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} AdminSection */
/** @typedef {Record<string, unknown>} Settings */
/** @typedef {{
 * keys: ReadonlySet<string>,
 * read(document: Settings): Settings,
 * writeOnly(key: string, before: Settings, after: Settings): boolean,
 * fields(fields: AdminField[], tr: Translate): AdminField[],
 * merge(document: Settings, settings: Settings, changed: readonly string[]): Settings
 * }} InlineNetwork */
/** @typedef {import('./media-browser-packages.mjs').PackageConfiguration} PackageConfiguration */
/** @typedef {Map<string, Pick<AdminField, 'kind' | 'options' | 'description' | 'statusKey' | 'required' | 'ordered'> & {label?: string}>} PolicyControls */
/** @typedef {{
 * read(id: string, tr: Translate, document?: unknown): Promise<{record: Record<string, unknown>, controls: PolicyControls}>,
 * reviewPolicy?(id: string): Promise<ConfigurationReview>,
 * reviewApproval?: ReviewConfiguration,
 * rename(id: string, previous: string, name: string, consume: () => void): Promise<void>,
 * }} AccountEditor */
/** @typedef {(path: string, options?: import('../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<Response>} AdminRequest */
/** @typedef {{document: unknown, revisionTag?: string, commit(value: unknown): Promise<void>, write: AdminRequest}} ConfigurationReview */
/** @typedef {(path: string, signal?: AbortSignal) => Promise<ConfigurationReview>} ReviewConfiguration */
/**
 * @typedef {{
 *   load(tr: Translate): Promise<{ section: AdminSection, values: Record<string, unknown>, editableFields: string[], baseline: unknown }>,
 *   pages?: {
 *     link(tr: Translate): import('../plugin-sdk/src/index.ts').UiSchemaOption,
 *     libraryLinks?(tr: Translate, locale: string): import('../plugin-sdk/src/index.ts').UiSchemaOption[],
 *     firstLibraryHelp?(locale: string): string,
 *     owns(page: string): boolean,
 *     load(page: string, tr: Translate, locale: string): Promise<AdminState>,
 *     act(id: string, values: AdminState['values'], baseline: AdminState['baselineSnapshot'], tr: Translate): Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>
 *   },
 *   accepts(key: string): boolean,
 *   act?(id: string, baseline: unknown, tr: Translate): Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult | undefined>,
 *   save(changes: Readonly<Record<string, unknown>>, baseline: unknown): Promise<void>
 * }} AdminExtension
 */

/** @param {string} event @param {string} [options] */
export function adminFeed(event, options = '0,3000') {
  return { event, start: JSON.stringify({ MessageType: event + 'Start', Data: options }),
    stop: JSON.stringify({ MessageType: event + 'Stop' }) };
}

// Keep native websocket vocabulary in the adapters. Each event prompts a
// fresh authorized read so snapshots and edit grants stay private to the source.
export const adminFeeds = {
  sessions: adminFeed('Sessions'),
  tasks: adminFeed('ScheduledTasksInfo'),
  activity: adminFeed('ActivityLogEntry'),
  libraries: { event: 'RefreshProgress' },
  // Updates publish activity without an installation completion event.
  extensions: { ...adminFeed('ActivityLogEntry'), additionalEvents: ['PackageInstallationCompleted', 'PackageUninstalled'] },
};

/** @param {string} page */
function livePage(page) {
  const topic = page.startsWith('task:') ? 'tasks' : page === 'plugins' || page === 'installed' ? 'extensions'
    : /^library:[^:]+$/.test(page) ? 'libraries' : page;
  if (!Object.hasOwn(adminFeeds, topic)) return;
  return { topic, refreshSeconds: topic === 'activity' || topic === 'extensions' ? 30 : 15 };
}

/** @type {AdminField[]} */
const serverFields = [
  { id: 'ServerName', kind: 'text', label: 'Server name', labelKey: 'server:name', required: true },
  { id: 'EnableMetrics', kind: 'switch', label: 'Expose server metrics', labelKey: 'server:metrics' },
  { id: 'QuickConnectAvailable', kind: 'switch', label: 'Allow device code sign-in', labelKey: 'server:quickConnect' },
];
const configurationPages = new Map([
  ['server', { label: 'All server settings', labelKey: 'server:all' }],
  ['encoding', { label: 'Transcoding', labelKey: 'server:encoding' }],
  ['network', { label: 'Network', labelKey: 'server:network' }],
  ['metadata', { label: 'Metadata', labelKey: 'server:metadata' }],
  ['xbmcmetadata', { label: 'NFO metadata', labelKey: 'server:xbmcmetadata' }],
  ['LiveTv', { label: 'Live TV settings', labelKey: 'server:liveTv' }],
  ['Branding', { label: 'Branding', labelKey: 'server:branding' }],
]);

/** @param {string} [locale] */
export function settingsPages(locale) {
  const tr = localize(adminLabels, locale ?? 'en-US');
  return [
    { value: 'system', label: tr('Server information') },
    { value: 'migration-inventory', label: tr('Migration inventory') },
    { value: 'counts', label: tr('Library statistics') },
    { value: 'activity', label: tr('Activity') },
    { value: 'logs', label: tr('Server logs') },
    { value: 'users', label: 'User accounts', labelKey: 'server:users' },
    { value: 'libraries', label: tr('Media libraries') },
    { value: 'sessions', label: tr('Sessions') },
    { value: 'devices', label: tr('Registered devices') },
    { value: 'keys', label: tr('API keys') },
    { value: 'tasks', label: 'Scheduled tasks', labelKey: 'server:tasks' },
    { value: 'plugins', label: 'Server plugins', labelKey: 'server:plugins' },
    ...Array.from(configurationPages, ([value, option]) => ({ value, ...option })),
  ];
}
const fieldOptions = new Map(Object.entries({
  ImageSavingConvention: ['Legacy', 'Compatible'],
  ChapterImageResolution: ['MatchSource', 'P144', 'P240', 'P360', 'P480', 'P720', 'P1080', 'P1440', 'P2160'],
  DownMixStereoAlgorithm: ['None', 'Dave750', 'NightmodeDialogue', 'Rfc7845', 'Ac4'],
  HardwareAccelerationType: ['none', 'amf', 'qsv', 'nvenc', 'v4l2m2m', 'vaapi', 'videotoolbox', 'rkmpp'],
  TonemappingAlgorithm: ['none', 'clip', 'linear', 'gamma', 'reinhard', 'hable', 'mobius', 'bt2390'],
  TonemappingMode: ['auto', 'max', 'rgb', 'lum', 'itp'], TonemappingRange: ['auto', 'tv', 'pc'],
  EncoderPreset: ['auto', 'placebo', 'veryslow', 'slower', 'slow', 'medium', 'fast', 'faster', 'veryfast', 'superfast', 'ultrafast'],
  DeinterlaceMethod: ['yadif', 'bwdif'], HlsAudioSeekStrategy: ['TrimCopiedAudio', 'TranscodeAudio'],
  SubtitleMode: ['Default', 'Always', 'OnlyForced', 'None', 'Smart'], SyncPlayAccess: ['CreateAndJoinGroups', 'JoinGroups', 'None'],
}));
const directorySettings = new Map([
  ['server', ['MetadataPath', 'CachePath']], ['encoding', ['TranscodingTempPath', 'FallbackFontPath']],
  ['LiveTv', ['RecordingPath', 'MovieRecordingPath', 'SeriesRecordingPath']],
]);

/** @param {string} name */
function settingLabel(name) {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function settingsRecord(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('response');
  return /** @type {Record<string, unknown>} */ (value);
}

const clearPrefix = 'clearSecret:';
const restorePrefix = 'restoreDefault:';
const credentialName = /(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key)$/i;
/** @param {AdminField[]} fields @param {Record<string, unknown>} values @param {AdminField} field @param {unknown} value @param {Translate} tr */
function addCredential(fields, values, field, value, tr) {
  const { id } = field;
  fields.push({ id, label: field.label, labelKey: field.labelKey, kind: 'secret',
    description: [field.description, tr('Leave blank to keep the stored value.')].filter(Boolean).join(' ') });
  values[id] = '';
  if (value) {
    const clear = clearPrefix + id;
    fields.push({ id: clear, label: tr('Clear stored value'), kind: 'switch', visibleWhen: { fieldId: id, equals: '' } });
    values[clear] = false;
  }
}

/** @param {AdminField[]} fields @param {Record<string, unknown>} values */
function describeEmptyPlugin(fields, values) {
  if (fields.length) return;
  fields.push({ id: 'empty', kind: 'status-card', label: 'Plugin configuration', labelKey: 'server:pluginSettings', statusKey: 'server:noEntries' });
  values.empty = 'No entries available.';
}

/** @param {NonNullable<PackageConfiguration['settings']>} settings @param {Record<string, unknown>} record @param {Translate} tr */
function packageForm(settings, record, tr) {
  /** @type {AdminField[]} */
  const fields = [];
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const field of settings.fields) {
    const start = fields.length;
    const value = record[field.id];
    const editor = settings.editors.get(field.id);
    if (editor) {
      fields.push(field);
      values[field.id] = editor.value;
    } else if (field.kind === 'secret' || field.kind === 'text' && credentialName.test(field.id)) {
      addCredential(fields, values, field, value, tr);
    } else {
      fields.push(field);
      values[field.id] = field.kind === 'rule-io' ? JSON.stringify(value, null, 2) : value ?? '';
    }
    if (settings.overrides?.includes(field.id)) {
      const id = restorePrefix + field.id;
      for (const input of fields.slice(start)) {
        input.conditions = [...input.conditions ?? [], { effect: 'enabled', fieldId: id, operator: 'equal', value: false }];
      }
      fields.push({ id, label: tr('Use plugin default') + ' · ' + field.label, kind: 'switch' });
      values[id] = false;
    }
  }
  const editableFields = fields.filter(field => field.kind !== 'status-card').map(field => field.id);
  describeEmptyPlugin(fields, values);
  return { fields, values, editableFields };
}

/** @param {string} name @param {Record<string, unknown>} record @param {string} prefix @param {Record<string, unknown>} values
 * @param {string | undefined} page @param {Translate} tr @param {PolicyControls} [controls]
 * @param {import('./media-browser-policy.mjs').PolicyOptions} [policy] */
function settingsSection(name, record, prefix, values, page, tr, controls, policy, minimumPadding = 0) {
  /** @type {AdminField[]} */
  const fields = [];
  for (const [key, value] of Object.entries(record)) {
    // Repository changes must go through the dedicated, source-aware editor.
    if (page === 'server' && (key === 'PluginRepositories' || key === 'TrickplayOptions' || key === 'MetadataOptions' && Array.isArray(value))
      || page === 'Branding' && key === 'SplashscreenLocation') continue;
    const id = prefix + key, label = settingLabel(key);
    const labelKey = page || prefix ? 'server:setting_' + key : undefined;
    if (key.startsWith(clearPrefix)) throw new Error('response');
    const control = controls?.get(key);
    const preference = page === 'network' ? networkInput(id, value, label, tr)
      : page === 'LiveTv' ? recordingInput(id, value, label, tr, minimumPadding)
      : page === 'encoding' ? encoderInput(id, value, label, tr)
      : page === 'server' ? serverInput(id, value, label, tr)
      : policy && policyInput(id, value, label, tr, policy);
    if (preference) {
      fields.push(preference.field);
      values[id] = preference.value;
    } else if (control) {
      fields.push({ id, label, labelKey: control.label ? undefined : labelKey, ...control });
      values[id] = control.kind === 'status-card' ? 'No entries available.' : control.kind === 'select' ? value ?? ''
        : prefix === 'preferences.' && control.ordered ? languageOrder(value) : value;
    } else if ((value == null || typeof value === 'string') &&
        (credentialName.test(key) || page === 'LiveTv' && key === 'RecordingPostProcessorArguments')) {
      addCredential(fields, values, { id, label, labelKey, kind: 'secret' }, value, tr);
    } else if (page === 'Branding' && (key === 'LoginDisclaimer' || key === 'CustomCss')) {
      if (value != null && typeof value !== 'string') throw new Error('response');
      fields.push({ id, label, labelKey, kind: 'text', multiline: true });
      values[id] = value ?? '';
    } else if (prefix === 'policy.' && (key === 'BlockedChannels' || key === 'BlockedMediaFolders')) {
      fields.push({ id, label: label + ' (read only)', labelKey: 'server:readOnly/' + key, kind: 'status-card',
        statusKey: Array.isArray(value) && value.length ? undefined : 'server:choice_None' });
      values[id] = Array.isArray(value) && value.length ? value.join(', ') : 'None';
    } else if (prefix === 'policy.' && key === 'EnableLyricManagement') {
      fields.push({ id: 'lyricPolicyNotice', kind: 'status-card', label: 'Lyric management permission', labelKey: 'server:lyricPermission', statusKey: 'server:lyricWarning' },
        { id, label: 'Allow this account to manage lyrics', labelKey, kind: 'select', required: true, options: [
          { value: 'choose', label: 'Choose permission', labelKey: 'server:choose' }, { value: 'allow', label: 'Allow', labelKey: 'server:allow' }, { value: 'deny', label: 'Deny', labelKey: 'server:deny' },
        ] });
      values.lyricPolicyNotice = 'The server does not report the stored lyric permission. Choose its intended value before applying a policy change.';
      values[id] = 'choose';
    } else if (page === 'network' && key === 'CertificatePath') {
      if (value != null && typeof value !== 'string') throw Error('response');
      fields.push({ id, label, labelKey, kind: 'file-picker' });
      values[id] = value ?? '';
    } else if (page && directorySettings.get(page)?.includes(key) && (value == null || typeof value === 'string')) {
      fields.push({ id, label, labelKey, kind: 'directory-picker' });
      values[id] = value ?? '';
    } else if (value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'string')) {
      fields.push({ id, label, labelKey, kind: 'key-value-table' });
      values[id] = value;
    } else if (fieldOptions.get(key)?.includes(String(value))) {
      fields.push({ id, label, labelKey, kind: 'select', options: fieldOptions.get(key)?.map(value => ({ value, label: settingLabel(value), labelKey: labelKey ? 'server:choice_' + value : undefined })) });
      values[id] = value;
    } else if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
      const kind = typeof value === 'boolean' ? 'switch' : typeof value === 'number' ? 'number' : 'text';
      fields.push({ id, label, labelKey, kind });
      values[id] = value;
    } else {
      fields.push({ id, label: label + ' (JSON)', labelKey: labelKey ? 'server:json/' + key : undefined, kind: 'rule-io' });
      values[id] = JSON.stringify(value, null, 2);
    }
  }
  return { id: prefix || 'settings', title: name, fields };
}

/** @param {AdminField} field @param {unknown} value @param {unknown} before @param {PackageConfiguration['settings']} [settings]
 * @param {unknown} [priorAccounts] */
function settingValue(field, value, before, settings, priorAccounts) {
  const editor = settings?.editors.get(field.id);
  if (editor) {
    const parsed = editor.parse(value, priorAccounts);
    if (!settings?.accepts(field.id, parsed)) throw new Error('invalid-setting');
    return parsed;
  }
  if (field.id === 'policy.EnableLyricManagement' && field.kind === 'select') {
    if (value !== 'allow' && value !== 'deny') throw new Error('lyric-permission-required');
    return value === 'allow';
  }
  if (field.kind === 'record-list' && field.id.startsWith('policy.')) return policyRecords(field, value, before);
  if (field.kind === 'rule-io' && typeof value === 'string') {
    let parsed;
    try { parsed = JSON.parse(value); } catch { throw new Error('invalid-setting'); }
    if (settings ? settings.accepts(field.id, parsed)
      : before === null || (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) === Array.isArray(before))) return parsed;
  }
  if (settings && !settings.accepts(field.id, value)) throw new Error('invalid-setting');
  if (field.kind === 'key-value-table' && value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => key.trim() && typeof item === 'string')) return value;
  if (field.kind === 'multiselect' && Array.isArray(value) && new Set(value).size === value.length
    && value.every(item => field.options?.some(option => option.value === item))) return value;
  if ((field.kind === 'directory-picker' || field.kind === 'file-picker') && typeof value === 'string') return value;
  if (field.kind === 'select' && field.options?.some(option => option.value === value)
    || field.kind === 'switch' && typeof value === 'boolean'
    || field.kind === 'number' && typeof value === 'number' && (field.step !== 1 || Number.isInteger(value)) && !fieldValueIssue(field, value)
    || (field.kind === 'text' || field.kind === 'secret') && typeof value === 'string') return value;
  throw new Error('invalid-setting');
}

/** @param {string} id @param {string} name */
function configurationPageAdapter(id, name) {
  return [
    '(() => {',
    'const pageName = ' + JSON.stringify(name) + ';',
    'const owner = ' + JSON.stringify(id.replace(/-/g, '').toLowerCase()) + ';',
    'function check(id) { if (typeof id !== "string" || id.replace(/-/g, "").toLowerCase() !== owner) throw new Error("Permission denied"); }',
    'window.ApiClient = Object.freeze({',
    '  async getPluginConfiguration(id) { check(id); return window.settingsDocument.read(); },',
    '  async updatePluginConfiguration(id, value) { check(id); await window.settingsDocument.save(value); }',
    '});',
    'const busy = value => document.body.setAttribute("aria-busy", String(value));',
    'window.Dashboard = Object.freeze({ showLoadingMsg: () => busy(true), hideLoadingMsg: () => busy(false),',
    '  processPluginConfigurationUpdateResult: () => busy(false) });',
    'document.addEventListener("settings-ready", event => event.detail.waitUntil((async () => {',
    '  const views = document.querySelectorAll("[data-role=page], .type-interior");',
    '  for (const view of views.length ? views : [document]) {',
    '    const controller = view.getAttribute?.("data-controller");',
    '    const params = { name: pageName };',
    '    if (controller) {',
    '      const name = controller.startsWith("__plugin/") ? controller.slice(9) : controller;',
    '      const module = await window.settingsDocument.loadModule("configurationpage?name=" + encodeURIComponent(name));',
    '      new module.default(view, params);',
    '    }',
    '    for (const type of ["viewinit", "viewbeforeshow", "pageshow", "viewshow"]) {',
    '      view.dispatchEvent(new CustomEvent(type, { bubbles: true, detail: { params, isRestored: false } }));',
    '    }',
    '  }',
    '})()), { once: true });',
    '})();',
  ].join('\n');
}

// A task's wire key survives resource changes and a different server UI language.
// Only known built-in tasks opt into standard contract terms.
/** @type {Map<string, [string, string]>} */
const taskVocabulary = new Map([
  ['PluginUpdates', ['TaskUpdatePlugins', 'TasksApplicationCategory']],
  ['RefreshLibrary', ['TaskRefreshLibrary', 'TasksLibraryCategory']],
  ['RefreshPeople', ['TaskRefreshPeople', 'TasksLibraryCategory']],
  ['RefreshChapterImages', ['TaskRefreshChapterImages', 'TasksLibraryCategory']],
  ['RefreshTrickplayImages', ['TaskRefreshTrickplayImages', 'TasksLibraryCategory']],
  ['AudioNormalization', ['TaskAudioNormalization', 'TasksLibraryCategory']],
  ['KeyframeExtraction', ['TaskKeyframeExtractor', 'TasksLibraryCategory']],
  ['TaskExtractMediaSegments', ['TaskExtractMediaSegments', 'TasksLibraryCategory']],
  ['DownloadLyrics', ['TaskDownloadMissingLyrics', 'TasksLibraryCategory']],
  ['DownloadSubtitles', ['TaskDownloadMissingSubtitles', 'TasksLibraryCategory']],
  ['RefreshInternetChannels', ['TaskRefreshChannels', 'TasksChannelsCategory']],
  ['RefreshGuide', ['TaskRefreshGuide', 'TasksLiveTvCategory']],
  ['CleanActivityLog', ['TaskCleanActivityLog', 'TasksMaintenanceCategory']],
  ['CleanLogFiles', ['TaskCleanLogs', 'TasksMaintenanceCategory']],
  ['DeleteCacheFiles', ['TaskCleanCache', 'TasksMaintenanceCategory']],
  ['DeleteTranscodeFiles', ['TaskCleanTranscode', 'TasksMaintenanceCategory']],
  ['MoveTrickplayImages', ['TaskMoveTrickplayImages', 'TasksMaintenanceCategory']],
  ['CleanupUserDataTask', ['CleanupUserDataTask', 'TasksMaintenanceCategory']],
]);
/** @param {string | undefined} key */
function taskLabel(key) {
  const terms = key && taskVocabulary.get(key);
  return terms ? { labelKey: 'server:' + terms[0] } : key ? {} : { labelKey: 'server:task' };
}

/** @param {string} id @param {{Key?: string, Name: string, State?: string, Category?: string, Description?: string,
 * CurrentProgressPercentage?: number, LastExecutionResult?: {Status?: string}}} record
 * @param {Record<string, unknown>} values @param {Translate} tr @returns {AdminField} */
function taskStatus(id, record, values, tr) {
  const terms = record.Key && taskVocabulary.get(record.Key);
  const percentage = record.CurrentProgressPercentage;
  const progress = (record.State === 'Running' || record.State === 'Cancelling') && typeof percentage === 'number' &&
    Number.isFinite(percentage) && percentage >= 0 && percentage <= 100
    ? tr.number(percentage / 100, { style: 'percent', maximumFractionDigits: 1 }) : '';
  const status = { category: String(record.Category ?? ''), state: String(record.State ?? ''), progress,
    description: String(record.Description ?? ''), result: String(record.LastExecutionResult?.Status ?? '') };
  values[id] = Object.values(status).filter(Boolean).join('\n');
  return { id, label: record.Name, kind: 'status-card', ...taskLabel(record.Key),
    statusKey: 'server:taskStatus' + (terms ? '.' + terms[0] + '.' + terms[1] : record.Key ? '.custom' : ''),
    textParameters: status };
}

/** @param {AdminRequest} request @param {string} root
 * @param {{ extension?: AdminExtension, accountEditor?: AccountEditor, queryUser?: boolean, copyAccounts?: boolean | (() => Promise<boolean>), reviewConfiguration?: ReviewConfiguration,
 *   accountTemplate?: import('./account-copy.mjs').AccountTemplate, splashscreen?: boolean | { locationMode(version: unknown): 'preserved' | 'visible' | 'reset' },
 *   policy?: Pick<import('./media-browser-policy.mjs').PolicyOptions, 'unrated' | 'dayGroups' | 'separateSubtitleGrants'> & Parameters<typeof policyChoices>[4],
 *   access?: Pick<import('./media-browser-policy-access.mjs').AccessOptions, 'subfolders' | 'reportedIds'>,
 *   libraryEditor?: import('./media-browser-libraries.mjs').LibraryEditor, shortLibraryLanguages?: boolean,
 *   accessibleCaptions?: () => Promise<boolean>,
 *   validateDirectory?: ReturnType<typeof directoryValidator>, paths?: ReturnType<typeof serverPaths>,
 *   allowPublishedEquals?: boolean, inlineNetwork?: InlineNetwork, minimumPadding?: number,
 *   recordingFolders?: () => Promise<unknown>,
 *   networkEditor?: { page: string, label: string, load(tr: Translate): Promise<AdminState>,
 *     save(form: AdminState['baselineSnapshot'], changes: AdminState['values'], tr: Translate,
 *       consume: () => () => void): Promise<AdminState> },
 *   packages?: Parameters<typeof packageAdmin>[2], storageInfo?: boolean, categoryCountsOnly?: boolean, labels?: Record<string, readonly string[]>,
 *   encodingFields?: readonly AdminField[], metadataFormat?: 'item' | 'linked', metadataLockIds?: Readonly<Record<string, number>>,
 *   encodingPages?: (settings: Readonly<Record<string, unknown>>, tr: Translate) => AdminState['pages'],
 *   channelManagement?: (tr: Translate, userId?: string) => ReturnType<typeof import('./media-browser-channels.mjs').channelAdministration>,
 *   itemOnly?: boolean, selfPolicy?: boolean, reviewDeletion?: ReviewConfiguration }
 *   & Parameters<typeof backupAdmin>[2] & Parameters<typeof accountAdmin>[2] & Parameters<typeof connectedClients>[2] & Parameters<typeof accessKeys>[2]
 *   & Parameters<typeof logAdmin>[2] & Parameters<typeof taskSchedule>[2] & Parameters<typeof liveSourceAdmin>[2]
 *   & Parameters<typeof systemAdmin>[2]} [options] */
export function adminOperations(request, root, options = {}) {
  const { extension, packages, postDeletes = false } = options;
  const labels = options.labels ? { ...adminLabels, ...options.labels } : adminLabels;
  let locale = 'en-US', translate = localize(labels, locale);
  /** @type {AdminFormats} */
  let formats = {};
  /** @type {ReturnType<typeof localize>} */
  const message = (key, values) => translate(key, values);
  /** @type {Translate} */
  const tr = Object.assign(message, {
    /** @param {string[]} values */
    list(values) {
      try { return new Intl.ListFormat(locale, { type: 'unit', style: 'short' }).format(values); }
      catch { return values.join(/^(zh|ja)\b/i.test(locale) ? '、' : /^ar\b/i.test(locale) ? '، ' : ', '); }
    },
    /** @param {unknown} value */
    timestamp(value) {
      if (typeof value !== 'string') return '';
      // Only convert instants. A date without a time zone must not move to a different day.
      if (!/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:?\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) return value;
      try { return localTimestamp(value, { locale, ...formats }); } catch { return value; }
    },
    /** @param {number} value @param {Intl.NumberFormatOptions} [settings] */
    number(value, settings) {
      try { return value.toLocaleString(formats.formatLocale ?? locale, settings); }
      catch { return value.toLocaleString('en-US', settings); }
    },
  });
  const accounts = accountAdmin(tr, request, options);
  const copy = options.copyAccounts ? accountCopy(tr, request, options.currentUser, options.reviewConfiguration,
    typeof options.copyAccounts === 'function' ? options.copyAccounts : undefined, options.accountTemplate) : undefined;
  const clients = connectedClients(tr, request, options);
  const keys = accessKeys(tr, request, options);
  const logs = logAdmin(tr, request, options);
  const system = systemAdmin(tr, request, options);
  const schedule = taskSchedule(tr, request, options);
  const manager = packageAdmin(tr, request, packages, options.reviewConfiguration, root);
  const backup = backupAdmin(tr, request, options);
  const validateDirectory = options.validateDirectory ?? directoryValidator(request);
  /** @type {WeakMap<object, ReturnType<typeof serverPaths>>} */
  const directories = new WeakMap();
  /** @param {object} snapshot */
  function paths(snapshot) {
    if (options.paths) return options.paths;
    let browser = directories.get(snapshot);
    if (!browser) directories.set(snapshot, browser = serverPaths(request));
    return browser;
  }
  const metadata = metadataEditor(tr, request, options);
  const libraries = libraryAdmin(tr, request, (name, record, prefix, values) =>
    settingsSection(name, record, prefix, values, undefined, tr), postDeletes, validateDirectory,
    options.reviewConfiguration, options.libraryEditor, options.shortLibraryLanguages, options.currentUser ? metadata.authorize : undefined);
  const live = liveSourceAdmin(tr, request, options);
  const stations = options.channelManagement?.(tr, options.currentUser);
  /** @type {WeakMap<object, Awaited<ReturnType<NonNullable<typeof stations>['editor']>>>} */
  const channelEditors = new WeakMap();
  const branding = options.splashscreen ? splashscreenAdmin(tr, request, options.reviewConfiguration,
    typeof options.splashscreen === 'object' ? options.splashscreen.locationMode : undefined) : undefined;
  const defaults = providerDefaults(request, tr, options.reviewConfiguration);
  // Keep the original wire records on this connection. Bound retention to one
  // revision per fixed settings page and one per kind of record editor.
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let revision = 0;
  /** @type {Map<string, { revision: string, snapshot: AdminState['baselineSnapshot'], actions?: Map<string, Set<string>>, writing?: boolean }>} */
  const forms = new Map();
  /** @param {string} page */
  const slot = page => configurationPages.has(page) || page === 'trickplay' || page === 'repositories' || page === packages?.local?.link.value || page === 'installed' ? page
    : page === options.networkEditor?.page ? page
    : extension?.pages?.owns(page) ? 'extension'
    : page === 'live-sources' || page === 'live-discover' ? 'live-sources'
    : stations && (stations.channelDirectory(page) || page.startsWith(stations.details)) ? 'live-station'
    : defaults.owns(page) ? 'defaults'
    : ['overview', 'libraries', 'sessions', 'devices', 'keys', 'users', 'system'].includes(page) ? page : page.startsWith('library:') ? 'library'
    : page.startsWith('device:') ? 'devices'
    : page.startsWith('viewers:') ? 'viewers'
    : page.startsWith('task:') ? 'task'
    : metadata.owns(page) ? 'metadata'
    : page.startsWith('package:') ? 'catalog'
    : page.startsWith('user:') || copy?.owns(page) ? 'account'
    : page.startsWith('plugin:') || page.startsWith('html:') ? 'plugin' : undefined;
  /** @param {AdminState} state @returns {AdminState} */
  function publish(state) {
    const snapshot = state.baselineSnapshot, page = snapshot.page;
    const key = typeof page === 'string' && slot(page);
    if (!key) return state;
    const grant = sessionId + '/' + ++revision;
    const form = { revision: grant, snapshot };
    if (['overview', 'users', 'account', 'system', 'devices', 'viewers', 'keys', 'task', 'repositories', 'live-station', 'installed', 'catalog'].includes(key) ||
        key === packages?.local?.link.value ||
        key === 'library' && page.endsWith(':refresh')) {
      /** @type {Map<string, Set<string>>} */
      const actions = new Map();
      for (const { fields } of state.schema.sections) {
        const inputs = fields.filter(f => !['danger-action', 'status-card', 'image-preview'].includes(f.kind)).map(f => f.id);
        for (const field of fields) if (field.kind === 'danger-action') {
          actions.set(field.id, new Set(field.attachment ? [...inputs, field.id] : inputs));
        }
      }
      forms.set(key, { ...form, actions });
    } else forms.set(key, form);
    return JSON.parse(JSON.stringify({ ...state, baselineSnapshot: { page, revision: grant } }));
  }
  /** @param {AdminState['baselineSnapshot']} baseline */
  function resolveForm(baseline) {
    const page = baseline.page;
    const key = typeof page === 'string' && slot(page);
    if (!key) return baseline;
    const form = forms.get(key);
    if (!form || form.writing || form.revision !== baseline.revision || form.snapshot.page !== page) throw new Error('configuration-changed');
    return form.snapshot;
  }
  // A page can be replaced during its final asynchronous permission check.
  // Claim that exact page before sending a write, and never publish an old
  // response over the account or plugin that the user has since opened.
  /** @param {string} page @param {AdminState['baselineSnapshot']} baseline
   * @param {() => Promise<unknown>} send @param {() => Promise<AdminState>} confirm */
  async function commitForm(page, baseline, send, confirm) {
    const key = slot(page);
    const form = key && forms.get(key);
    if (!key || !form || form.writing || form.snapshot !== baseline) throw Error('configuration-changed');
    form.writing = true;
    let accepted = false;
    try {
      await send();
      accepted = true;
      if (forms.get(key) !== form) throw Error('configuration-unverified');
      const state = await confirm();
      if (forms.get(key) !== form) throw Error('configuration-unverified');
      return publish(state);
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      const status = /** @type {{status?: number} | null} */ (reason)?.status;
      const denied = code === 'unauthorized' || code === 'forbidden';
      if (!accepted && (denied || code === 'configuration-changed' || code === 'invalid-setting' ||
          status === 400 || status === 409 || status === 412 || status === 422)) {
        form.writing = false;
        throw reason;
      }
      if (forms.get(key) === form) forms.delete(key);
      if (denied) throw reason;
      throw Error('configuration-unverified');
    }
  }
  // Check again after the last asynchronous read. Consume before the write,
  // including when a server accepts a command but the response is lost.
  /** @param {AdminState['baselineSnapshot']} baseline @param {string} action @param {Readonly<Record<string, unknown>>} values */
  function reviewedAction(baseline, action, values) {
    const snapshot = resolveForm(baseline);
    const key = typeof snapshot.page === 'string' && slot(snapshot.page);
    const inputs = key && forms.get(key)?.actions?.get(action);
    if (!key || !inputs || Object.keys(values).some(id => !inputs.has(id))) throw new Error('forbidden');
    return { snapshot, consume() {
      resolveForm(baseline);
      forms.delete(key);
    } };
  }
  /** @param {string} resource */
  async function get(resource) {
    return readConfiguration(resource, await request(resource));
  }
  /** @param {string} id @param {unknown} selection */
  async function pageResources(id, selection) {
    if (packages?.guard) {
      const resources = await (await packages.guard.dashboard(id, selection)).json();
      const names = new Set();
      if (!Array.isArray(resources) || resources.some(entry => {
        if (typeof entry?.Name !== 'string' || !entry.Name.trim() || names.has(entry.Name.toLowerCase())
          || typeof entry.DisplayName !== 'string' || typeof entry.ResourceOnly !== 'boolean'
          || !['text/html', 'application/javascript', 'application/x-javascript', 'text/css'].includes(entry.ContentType)) return true;
        names.add(entry.Name.toLowerCase());
        return false;
      })) throw Error('response');
      return resources;
    }
    const resources = await get('web/ConfigurationPages');
    if (!Array.isArray(resources)) throw new Error('response');
    // ConfigurationPage resolves resources by case-insensitive name alone.
    // A duplicate name must never give one plugin access to another's controller.
    const names = new Set(), duplicates = new Set();
    for (const resource of resources) {
      if (typeof resource?.Name !== 'string') continue;
      const name = resource.Name.toLowerCase();
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    const owner = id.replace(/-/g, '').toLowerCase();
    return resources.filter(entry => typeof entry?.PluginId === 'string' && typeof entry.Name === 'string'
      && !duplicates.has(entry.Name.toLowerCase()) && entry.PluginId.replace(/-/g, '').toLowerCase() === owner);
  }
  /** @param {Record<string, unknown>} entry */
  function editorPage(entry) {
    return packages?.guard ? entry.ContentType === 'text/html' && entry.ResourceOnly === false
      : !/\.(?:m?js|css)$/i.test(String(entry.Name));
  }
  /** @param {string} id @param {unknown} selection @param {string} name */
  function pageContent(id, selection, name) {
    return packages?.guard ? packages.guard.dashboard(id, selection, name)
      : request('web/ConfigurationPage?' + new URLSearchParams({ name }));
  }
  /** @param {string} resource @param {unknown} body @param {number} [timeoutMs] */
  async function post(resource, body, timeoutMs) {
    return request(resource, { method: 'POST', body: writeConfiguration(resource, body), timeoutMs });
  }

  /** @param {string} page */
  const settingsPath = page => configurationPath(page === 'trickplay' || page === 'network' && options.inlineNetwork ? 'server' : page);

  /** @param {string} page @param {'form'} [presentation] @param {ConfigurationReview} [review]
   * @param {PackageConfiguration} [selected] @param {AdminState['values']} [query] @returns {Promise<AdminState>} */
  async function loadPage(page, presentation, review, selected, query) {
    const configuration = configurationPages.get(page === 'trickplay' ? 'server' : page);
    if (copy?.owns(page)) return copy.load(page);
    copy?.reset();
    if (metadata.owns(page)) return metadata.load(page);
    if (defaults.owns(page)) return defaults.load(page);
    if (options.networkEditor?.page === page) return options.networkEditor.load(tr);
    if (extension?.pages?.owns(page)) return extension.pages.load(page, tr, locale);
    if (systemPage(page)) return system.load(page, query);
    if (page === 'logs' || page.startsWith('log:')) return logs.load(page);
    if (manager.owns(page)) return manager.load(page);
    if (libraries.owns(page)) {
      const state = await libraries.load(page, review, page === 'libraries' ? extension?.pages?.firstLibraryHelp?.(locale) : undefined);
      if (page !== 'libraries' || !extension?.pages?.libraryLinks) return state;
      return { ...state, pages: [...(state.pages ?? []), ...extension.pages.libraryLinks(tr, locale)] };
    }
    if (page === 'live-sources' || page === 'live-discover') {
      const state = await live.load(page === 'live-discover');
      return stations && page === 'live-sources' ? stations.attach(state) : state;
    }
    if (stations?.channelDirectory(page)) return { ...await stations.directory(page, query), baselineSnapshot: { page } };
    if (stations && page.startsWith(stations.details)) {
      const view = await stations.editor(page);
      const baselineSnapshot = { page };
      channelEditors.set(baselineSnapshot, view);
      return { ...view.state, baselineSnapshot };
    }
    if (page.startsWith('live-lineup:')) return live.lineups.load(page);
    if (page.startsWith('live-map:')) return live.mappings.load(page);
    if (page === 'users') return accounts.index();
    if (page === 'keys') return keys.load();
    if (page === 'devices' || page.startsWith('device:')) return clients.devicePage(page);
    if (page === 'sessions') return clients.sessionPage();
    if (page.startsWith('viewers:')) return clients.viewers.load(page);
    if (page === 'tasks') {
      const title = 'Scheduled tasks';
      /** @type {Record<string, unknown>} */
      const values = {};
      const items = await get('ScheduledTasks');
      if (!Array.isArray(items)) throw new Error('response');
      const pages = items.map(entry => {
        if (typeof entry?.Name !== 'string' || typeof entry.Id !== 'string' || !adminGuid.test(entry.Id)) throw new Error('response');
        return { value: 'task:' + entry.Id, label: entry.Name, ...taskLabel(entry.Key) };
      });
      const active = items.filter(row => row.State === 'Running' || row.State === 'Cancelling');
      const fields = active.map(row => taskStatus('taskState:' + row.Id, row, values, tr));
      if (!pages.length) {
        fields.push({ id: 'empty', kind: 'status-card', label: title, labelKey: 'server:' + page, statusKey: 'server:noEntries' });
        values.empty = 'No entries available.';
      }
      return { schema: { version: 1, sections: [{ id: page, title, titleKey: 'server:' + page, fields }] },
        pages, values, baselineSnapshot: { page } };
    }
    if (page.startsWith('plugin:') || page.startsWith('html:')) {
      const [type, id, name] = page.split(':');
      if (!id || !adminGuid.test(id) || page !== [type, id, ...(name ? [name] : [])].join(':')) throw new Error('forbidden');
      const current = selected ?? await packages?.guard?.configuration(id, locale);
      const checked = current?.review ?? review;
      const record = settingsRecord(checked ? checked.document : await get('Plugins/' + id + '/Configuration'));
      const snapshot = { page, record, selection: current?.selection };
      if (current?.settings) {
        if (type !== 'plugin' || name) throw new Error('forbidden');
        const { fields, values, editableFields } = packageForm(current.settings, record, tr);
        const section = { id: 'settings', title: 'Plugin configuration', titleKey: 'server:pluginSettings', fields };
        return { schema: { version: 1, sections: [section] }, values, editableFields,
          baselineSnapshot: { ...snapshot, accounts: current.settings.accounts, overrides: current.settings.overrides } };
      }
      const owned = await pageResources(id, current?.selection);
      if (type === 'html') {
        const resource = owned.find(entry => encodeURIComponent(entry.Name) === name && editorPage(entry));
        if (!resource) throw new Error('forbidden');
        if (presentation === 'form') {
          /** @type {Record<string, unknown>} */
          const values = {};
          const section = settingsSection(resource.DisplayName || resource.Name, record, '', values, undefined, tr);
          const editableFields = section.fields.map(field => field.id);
          describeEmptyPlugin(section.fields, values);
          return { schema: { version: 1, sections: [section] }, values, editableFields,
            baselineSnapshot: { ...snapshot, presentation } };
        }
        const response = await pageContent(id, current?.selection, resource.Name);
        if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/html') {
          await response.body?.cancel();
          throw new Error('unsupported');
        }
        const title = resource.DisplayName || resource.Name;
        return { schema: { version: 1, sections: [{ id: 'editor', title, fields: [
          { id: 'configuration', kind: 'rule-io', label: 'Plugin configuration', labelKey: 'server:pluginSettings' },
        ] }] }, document: { title, valueField: 'configuration', origin: new URL(root).origin,
          adapterScript: configurationPageAdapter(id, resource.Name), html: await response.text() },
        values: { configuration: JSON.stringify(record, null, 2) }, editableFields: ['configuration'],
        baselineSnapshot: { ...snapshot, pluginId: id, resources: owned.map(entry => entry.Name) } };
      }
      if (name) throw new Error('forbidden');
      /** @type {Record<string, unknown>} */
      const values = {};
      const section = { ...settingsSection('Plugin configuration', record, '', values, undefined, tr), titleKey: 'server:pluginSettings' };
      const pages = owned.filter(editorPage).map(entry => ({
          value: 'html:' + id + ':' + encodeURIComponent(entry.Name), label: entry.DisplayName || entry.Name, requiresHtml: true,
        }));
      const editableFields = section.fields.map(field => field.id);
      for (const entry of pages) {
        let fieldId = entry.value;
        while (Object.prototype.hasOwnProperty.call(values, fieldId)) fieldId = '_' + fieldId;
        section.fields.push({ id: fieldId, kind: 'sandbox-html-link', label: entry.label });
        values[fieldId] = entry.value;
      }
      describeEmptyPlugin(section.fields, values);
      return { schema: { version: 1, sections: [section] }, values, editableFields, pages, baselineSnapshot: snapshot };
    }
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {AdminSection[]} */
    const sections = [];
    let record;
    let policyBindings;
    let accessBindings;
    let languageBindings;
    let destinations;
    let pages;
    let history;
    if (configuration) {
      if (page === 'Branding' && branding) review ??= await options.reviewConfiguration?.(configurationPath(page));
      record = review ? { ...settingsRecord(review.document) } : settingsRecord(await get(settingsPath(page)));
      if (page === 'trickplay') {
        const editor = previewPage(record, tr);
        return { ...editor, baselineSnapshot: { ...editor.baselineSnapshot, document: record } };
      }
      if (page === 'server') {
        for (const key of directorySettings.get(page) ?? []) if (!Object.hasOwn(record, key)) record[key] = undefined;
        const previews = previewLink(record, tr);
        if (previews) pages = [previews];
        const providers = defaults.link(record);
        if (providers) pages = [...pages ?? [], providers];
      }
      if (page === 'network' && options.inlineNetwork) {
        const document = record;
        record = options.inlineNetwork.read(document);
        const section = settingsSection(configuration.label, record, '', values, page, tr);
        const fields = options.inlineNetwork.fields(section.fields, tr);
        return { schema: { version: 1, sections: [{ ...section, titleKey: configuration.labelKey, fields }] }, values,
          editableFields: fields.filter(field => field.kind !== 'status-card').map(field => field.id),
          baselineSnapshot: { page, record, document } };
      }
      // The native serializer omits null text. Leave absent fields undefined so
      // unrelated edits do not turn an omitted setting into an empty string.
      if (page === 'network') {
        if (options.networkEditor) pages = [{ value: options.networkEditor.page, label: tr(options.networkEditor.label) }];
        for (const key of ['CertificatePath', 'CertificatePassword']) {
          if (!Object.hasOwn(record, key)) record[key] = undefined;
        }
      }
      if (page === 'Branding') {
        for (const key of ['LoginDisclaimer', 'CustomCss']) {
          if (!Object.hasOwn(record, key)) record[key] = undefined;
        }
      }
      if (page === 'LiveTv') {
        if (Array.isArray(record.TunerHosts) || Array.isArray(record.ListingProviders)) {
          pages = [{ value: 'live-sources', label: tr('Live TV sources') }];
        }
        delete record.TunerHosts;
        delete record.ListingProviders;
        recordingDefaults(record, directorySettings.get(page) ?? []);
        const offered = await options.recordingFolders?.();
        if (offered !== undefined) destinations = recordingChoices(record, settingsRecord(offered), tr);
      }
      const { label: title, labelKey: titleKey } = configuration;
      if (page === 'xbmcmetadata') {
        const { UserId, ...other } = record;
        const accounts = accountChoices(await get('Users'));
        const owner = accountField({ id: 'UserId', kind: 'select', label: tr('User data in NFO files'),
          description: tr('NFO files can include play history, progress, ratings and favorites for the selected account.') }, UserId, accounts, tr);
        const section = settingsSection(title, other, '', values, page, tr);
        section.fields.unshift(owner.field);
        values.UserId = owner.value;
        return { schema: { version: 1, sections: [{ ...section, titleKey }] }, values,
          editableFields: section.fields.filter(field => field.kind !== 'status-card').map(field => field.id),
          baselineSnapshot: { page, record: { ...record, UserId }, accounts } };
      }
      if (page === 'encoding' && options.encodingFields) {
        pages = options.encodingPages?.(record, tr);
        // Keep the entire wire document private for the next optimistic merge.
        // Some servers omit a directory until an administrator selects one.
        const fields = [];
        for (const field of options.encodingFields) {
          const key = field.id;
          if (field.kind === 'directory-picker' && !Object.hasOwn(record, key)) record[key] = null;
          if (!Object.hasOwn(record, key)) continue;
          const value = field.kind === 'directory-picker' ? record[key] ?? '' : record[key];
          if (field.kind === 'directory-picker' ? typeof value !== 'string'
            : field.kind === 'number' ? typeof value !== 'number' : typeof value !== 'boolean') throw new Error('response');
          fields.push({ labelKey: 'server:setting_' + key, ...field });
          values[key] = value;
        }
        sections.push({ id: 'settings', title, titleKey, fields });
      } else {
        if (page === 'encoding') {
          for (const key of [...directorySettings.get(page) ?? [], 'QsvDevice', 'VaapiDevice']) {
            if (!Object.hasOwn(record, key)) record[key] = undefined;
          }
        }
        const hidden = destinations && new Set([...destinations].flatMap(([path, row]) => [path, row.id]));
        const visible = page === 'server' && options.inlineNetwork
          ? Object.fromEntries(Object.entries(record).filter(([key]) => !options.inlineNetwork?.keys.has(key)))
          : hidden ? Object.fromEntries(Object.entries(record).filter(([key]) => !hidden.has(key))) : record;
        const controls = page === 'server' ? await serverLanguages(request, visible) : undefined;
        const section = settingsSection(title, visible, '', values, page, tr, controls, undefined, options.minimumPadding);
        for (const [path, row] of destinations ?? []) {
          section.fields.push(row.field);
          values[path] = row.value;
        }
        sections.push({ ...section, titleKey });
      }
    } else if (page.startsWith('user:') && adminGuid.test(page.slice(5))) {
      const editor = await options.accountEditor?.read(page.slice(5), tr, review?.document);
      record = editor ? editor.record : review ? review.document : await get('Users/' + page.slice(5));
      if (!record?.Configuration || !record.Policy || record.Id != null && (typeof record.Id !== 'string'
          || !adminGuid.test(record.Id) || record.Id.replaceAll('-', '').toLowerCase() !== page.slice(5).replaceAll('-', '').toLowerCase())) {
        throw new Error('response');
      }
      const [choices, languages] = await Promise.all([
        policyChoices(request, settingsRecord(record.Policy), values, tr, options.policy),
        accountLanguages(request, settingsRecord(record.Configuration), options.shortLibraryLanguages === true, options.accessibleCaptions),
      ]);
      policyBindings = choices.bindings;
      languageBindings = languages;
      const access = await accessChoices(request, choices.visible, tr, { ...options.access, blocks: !!editor });
      accessBindings = access.bindings;
      const controls = new Map([...access.controls, ...editor?.controls ?? []]);
      const permissions = settingsSection('Account permissions', choices.visible, 'policy.', values, undefined, tr, controls,
        { ...options.policy, locale: formats.formatLocale ?? locale, hourCycle: formats.hourCycle });
      permissions.fields.unshift(...choices.fields);
      sections.push({ ...settingsSection('Account settings', record.Configuration, 'preferences.', values, undefined, tr, languages), titleKey: 'server:account' },
        { ...permissions, titleKey: 'server:permissions' });
    } else if (page.startsWith('task:') && adminGuid.test(page.slice(5))) {
      record = await schedule.read(page.slice(5));
      /** @type {AdminField[]} */
      const taskFields = [];
      const section = { id: 'schedule', title: 'Schedule', titleKey: 'server:schedule', fields: taskFields };
      const terms = taskVocabulary.get(record.Key);
      const taskType = terms?.[0] ?? (record.Key ? 'custom' : '');
      taskFields.push(taskStatus('taskState', record, values, tr));
      if (record.State === 'Running' || record.State === 'Idle') {
        const start = record.State === 'Idle';
        taskFields.push({ id: (start ? 'startTask:' : 'stopTask:') + page.slice(5),
          label: start ? 'Run task now' : 'Stop task', kind: 'danger-action',
          labelKey: start ? 'server:start' : 'server:stop', textParameters: { name: record.Name },
          confirmMessageKey: (start ? 'server:runTask' : 'server:stopTask') + (taskType ? '.' + taskType : ''),
          confirmMessage: (start ? 'Run ' : 'Stop ') + record.Name + '?' });
      }
      const triggers = schedule.controls(page, record.Triggers, values);
      return { schema: { version: 1, sections: [section, ...triggers.sections] },
        actionDraftKeys: triggers.actionDraftKeys, values, baselineSnapshot: { page, record } };
    } else throw new Error('forbidden');
    const editableFields = sections.flatMap(section => section.fields.filter(field =>
      field.kind !== 'status-card' && field.kind !== 'danger-action').map(field => field.id));
    if (page.startsWith('user:') && typeof record.Name === 'string') {
      sections.push(...accounts.controls(page.slice(5), record.Name, values, record.PrimaryImageTag));
      const [actions, related, approval] = await Promise.all([accounts.historyControls(record.Name, sections),
        copy?.links(page.slice(5)), options.approvals?.section(page.slice(5), record, tr)]);
      history = actions;
      pages = related;
      if (approval) {
        values.signInCode = '';
        sections.push(approval);
      }
    }
    if (page === 'Branding' && branding && typeof record.SplashscreenEnabled === 'boolean') {
      const { displayed, resets } = await branding.inspect(record);
      if (resets && sections[0]) {
        const warning = { id: 'brandingWarning', kind: /** @type {const} */ ('status-card'), label: tr('Custom splash screen') };
        sections[0] = { ...sections[0], fields: [warning, ...sections[0].fields] };
        values[warning.id] = tr('Saving branding settings on this server resets the custom image. Save your settings and enable the splash screen before uploading.');
      }
      sections.push(branding.controls(record, displayed));
      return { schema: { version: 1, sections }, values, editableFields,
        baselineSnapshot: { page, record, displayed, resets, brandingTag: review?.revisionTag } };
    }
    return { schema: { version: 1, sections }, values, editableFields, ...(pages && { pages }),
      baselineSnapshot: { page, record, ...(destinations && { destinations }), ...(history && { history }),
        ...(policyBindings && { policyBindings, accessBindings, languageBindings }) } };
  }

  /** @param {string} [page] @param {'form'} [presentation] @param {string} [uiLocale]
   * @param {AdminFormats} [display] @param {AdminState['values']} [query] @returns {Promise<AdminState>} */
  async function loadAdminState(page, presentation, uiLocale, display, query) {
    if (query !== undefined && !stations?.channelDirectory(page) && (!page || !systemPage(page) || !page.startsWith('activity'))) throw Error('forbidden');
    if (display || uiLocale) formats = display ?? {};
    if (uiLocale && locale !== uiLocale) {
      locale = uiLocale;
      translate = localize(labels, locale);
    }
    if (page !== undefined) {
      const state = await loadPage(page, presentation, undefined, undefined, query);
      const live = livePage(page);
      return publish(live ? { ...state, live } : state);
    }
    return publish(await loadOverview());
  }

  /** @returns {Promise<AdminState>} */
  async function loadOverview() {
    copy?.reset();
    // Older servers do not expose the backup API. Never suppress account or transport errors.
    const [configuration, extra, backups] = await Promise.all([get('System/Configuration'), extension?.load(tr), backup.load()]);
    settingsRecord(configuration);
    /** @type {Record<string, unknown>} */
    const values = {};
    const fields = serverFields.filter(field => Object.prototype.hasOwnProperty.call(configuration, field.id));
    for (const field of fields) values[field.id] = configuration[field.id] ?? (field.kind === 'switch' ? true : '');
    const editableFields = fields.map(field => field.id);
    /** @type {AdminSection[]} */
    const sections = fields.length ? [{ id: 'configuration', title: 'Server settings', titleKey: 'server:settings', fields }] : [];
    if (extra) {
      sections.push(extra.section);
      editableFields.push(...extra.editableFields);
      Object.assign(values, extra.values);
    }
    if (backups) {
      sections.push(...backups.sections);
      Object.assign(values, backups.values);
    }
    const selected = Object.fromEntries(fields.map(({ id }) => [id, configuration[id]]));
    /** @type {import('../plugin-sdk/src/index.ts').UiSchemaOption[]} */
    const pages = settingsPages(locale);
    if (extension?.pages) pages.push(extension.pages.link(tr));
    return { schema: { version: 1, sections }, values, editableFields, pages,
      baselineSnapshot: { page: 'overview', configuration: selected, ...(extra && { storage: extra.baseline }),
        ...(backups && { archives: backups.archives, backupTag: backups.tag, exportTag: backups.exportTag }) } };
  }

  /** @param {string} page @param {Readonly<Record<string, unknown>>} baseline @param {Readonly<Record<string, unknown>>} changes @param {'form'} [presentation] */
  async function savePage(page, baseline, changes, presentation) {
    const editor = metadata.owns(page) ? metadata : defaults.owns(page) ? defaults : undefined;
    if (editor && Object.keys(changes).length) {
      const prepared = await editor.prepareSave(page, baseline, changes);
      return commitForm(page, baseline, prepared.send, prepared.confirm);
    }
    const original = settingsRecord(baseline.record);
    const [type, id] = page.split(':');
    const resource = configurationPages.has(page) || page === 'trickplay' ? settingsPath(page)
      : id && adminGuid.test(id) && type === 'user' ? 'Users/' + id
      : id && adminGuid.test(id) && (type === 'plugin' || type === 'html') ? 'Plugins/' + id + '/Configuration' : undefined;
    const selected = id && resource && (type === 'plugin' || type === 'html')
      ? await packages?.guard?.configuration(id, locale, baseline.selection) : undefined;
    const keys = Object.keys(changes);
    const review = selected?.review ?? (resource && type === 'user' && id && options.accountEditor?.reviewPolicy
      && keys.every(key => key.startsWith('policy.')) ? await options.accountEditor.reviewPolicy(id)
      : resource ? await options.reviewConfiguration?.(resource) : libraries.owns(page) ? await libraries.review() : undefined);
    const latest = await loadPage(page, presentation, review, selected);
    const record = settingsRecord(latest.baselineSnapshot.record);
    if (!keys.length) {
      if (forms.get(slot(page) ?? '')?.snapshot !== baseline) throw Error('configuration-changed');
      return publish(latest);
    }
    const restores = selected?.settings ? keys.filter(key => key.startsWith(restorePrefix)).map(key => key.slice(restorePrefix.length)) : [];
    for (const key of restores) {
      if (!Array.isArray(baseline.overrides) || !baseline.overrides.includes(key)) throw Error('forbidden');
      if (!selected?.settings?.overrides?.includes(key)) throw Error('configuration-changed');
      if (changes[restorePrefix + key] !== true || Object.hasOwn(changes, key) || Object.hasOwn(changes, clearPrefix + key))
        throw Error('invalid-setting');
    }
    const section = latest.schema.sections.find(group => keys.every(key => group.fields.some(field => field.id === key)));
    if (!section || !keys.every(key => latest.editableFields?.includes(key))) throw new Error('forbidden');
    /** @param {Record<string, unknown>} values */
    async function savePlugin(values) {
      if (!id || !adminGuid.test(id)) throw new Error('forbidden');
      if (packages?.guard && latest.baselineSnapshot.selection !== baseline.selection) throw new Error('configuration-changed');
      if (review) await review.commit(values);
      else await post('Plugins/' + id + '/Configuration', values);
    }
    /** @param {Record<string, unknown>} expected @param {string[]} fields */
    async function confirmSettings(expected, fields) {
      const state = await loadPage(page, presentation);
      if (state.baselineSnapshot.selection !== baseline.selection) throw Error('configuration-unverified');
      const saved = settingsRecord(state.baselineSnapshot.record);
      if (page === 'LiveTv' && baseline.destinations instanceof Map) {
        for (const key of keys) if (baseline.destinations.has(key) && state.values[key] !== changes[key])
          throw Error('configuration-unverified');
      }
      for (const key of restores) {
        const overrides = state.baselineSnapshot.overrides;
        if (!Array.isArray(overrides) || overrides.includes(key) || !Object.hasOwn(saved, key)) throw Error('configuration-unverified');
      }
      const comparable = fields.filter(key => {
        if (page === 'network' && options.inlineNetwork?.writeOnly(key,
          settingsRecord(latest.baselineSnapshot.document), settingsRecord(state.baselineSnapshot.document))) return false;
        // Nullable named settings can disappear from the serialized response.
        if (page === 'LiveTv' && key === 'GuideDays' && expected[key] === null && saved[key] == null) return false;
        if (directorySettings.get(page)?.includes(key) && expected[key] === '' && saved[key] == null && state.values[key] === '') return false;
        return true;
      });
      verifySettings(expected, saved, comparable);
      return state;
    }
    if (latest.document) {
      if (typeof changes.configuration !== 'string') throw new Error('invalid-setting');
      const next = settingsRecord(JSON.parse(changes.configuration));
      const merged = new Map(Object.entries(record));
      /** @type {string[]} */
      const edited = [];
      for (const key of new Set([...Object.keys(original), ...Object.keys(next)])) {
        if (sameSetting(original[key], next[key])) continue;
        if (!sameSetting(original[key], record[key])) throw new Error('configuration-changed');
        edited.push(key);
        if (Object.prototype.hasOwnProperty.call(next, key)) merged.set(key, next[key]);
        else merged.delete(key);
      }
      const expected = Object.fromEntries(merged);
      return commitForm(page, baseline, () => savePlugin(expected), () => confirmSettings(expected, edited));
    }
    const user = page.startsWith('user:');
    if (page === 'Branding' && (baseline.displayed !== latest.baselineSnapshot.displayed ||
      baseline.resets !== latest.baselineSnapshot.resets)) throw new Error('configuration-changed');
    if (user && (original.Name !== record.Name || (original.Id == null) !== (record.Id == null))) throw new Error('configuration-changed');
    const policy = user && section.id === 'policy.';
    const part = policy ? 'Policy' : 'Configuration';
    // Keep source credentials inside the adapter. A full live TV settings write
    // must use the current lists even though they are absent from the draft.
    const target = user ? settingsRecord(record[part]) : page === 'LiveTv'
      ? settingsRecord(review ? review.document : await get(configurationPath(page))) : record;
    const before = user ? settingsRecord(original[part]) : original;
    if (policy) checkAccessPolicies(changes, before, target);
    if (page === 'server') checkResumeRange(before, target, changes);
    if (policy && section.fields.some(field => field.id === 'policy.EnableLyricManagement' && field.kind === 'select')
      && !Object.prototype.hasOwnProperty.call(changes, 'policy.EnableLyricManagement')) {
      throw new Error('lyric-permission-required');
    }
    const custom = libraries.owns(page) ? libraries.extraFields(latest.baselineSnapshot) : undefined;
    /** @type {string[]} */
    const direct = [];
    /** @type {string[]} */
    const grants = [];
    for (const field of section.fields) {
      if (!Object.prototype.hasOwnProperty.call(changes, field.id) || custom && Object.hasOwn(custom.values, field.id)) continue;
      if (selected?.settings && field.id.startsWith(restorePrefix)) {
        const key = field.id.slice(restorePrefix.length);
        if (!Object.hasOwn(before, key) || !sameSetting(before[key], target[key])) throw Error('configuration-changed');
        delete target[key];
        continue;
      }
      const clear = field.id.startsWith(clearPrefix);
      const id = clear ? field.id.slice(clearPrefix.length) : field.id;
      if (selected?.settings && (Array.isArray(baseline.overrides) && baseline.overrides.includes(id))
        !== (selected.settings.overrides?.includes(id) ?? false)) throw Error('configuration-changed');
      const key = user || libraries.owns(page) ? id.slice(section.id.length) : id;
      if (page === 'LiveTv' && selectRecordingFolder(key, changes[id], baseline.destinations,
        latest.baselineSnapshot.destinations, before, target)) continue;
      const paired = policy && writePolicyChoice(id, changes[id], baseline.policyBindings, latest.baselineSnapshot.policyBindings, before, target);
      if (paired) {
        direct.push(...paired);
        continue;
      }
      if (policy && writeAccessChoice(key, changes[id], baseline.accessBindings, latest.baselineSnapshot.accessBindings, target)) {
        grants.push(key);
        continue;
      }
      // The write-only lyric selector warns about the missing server value.
      // Sources reporting the actual permission use the switch and verify it.
      if (!(policy && key === 'EnableLyricManagement' && field.kind === 'select')) direct.push(key);
      if (!Object.prototype.hasOwnProperty.call(before, key) || !sameSetting(before[key], target[key])) throw new Error('configuration-changed');
      if (user && !policy && (key === 'AudioLanguagePreference' || key === 'SubtitleLanguagePreference')) {
        const bindings = /** @type {PolicyControls} */ (baseline.languageBindings);
        const offered = bindings?.get(key);
        if (!offered || offered.kind !== field.kind || offered.ordered !== field.ordered) throw Error('configuration-changed');
        const value = settingValue({ ...offered, id, label: field.label }, changes[id], before[key]);
        const codes = Array.isArray(value) ? value : [value];
        for (const code of codes) {
          const label = offered.options?.find(option => option.value === code)?.label;
          if (!label || label !== field.options?.find(option => option.value === code)?.label) throw Error('configuration-changed');
        }
        target[key] = Array.isArray(value) ? value.join(',') : value;
        continue;
      }
      if (clear) {
        if (changes[field.id] !== true || Object.hasOwn(changes, id)) throw new Error('invalid-setting');
        target[key] = '';
      } else {
        if (field.kind === 'secret' && slot(page) && (changes[id] === '' || Object.hasOwn(changes, clearPrefix + id))) throw new Error('invalid-setting');
        target[key] = page === 'trickplay' ? previewValue(field, changes[field.id])
          : page === 'LiveTv' && key === 'GuideDays' ? guideDays(changes[field.id])
          : page === 'xbmcmetadata' && key === 'UserId'
          ? accountValue(changes[field.id], baseline.accounts, latest.baselineSnapshot.accounts)
          : page === 'server' && field.kind === 'record-list' ? serverRecords(field, changes[field.id], before[key])
          : page === 'encoding' && (field.kind === 'record-list' || field.id === 'EncodingThreadCount' && field.kind === 'select')
          ? encoderValue(field, changes[field.id])
          : page === 'network' && field.kind === 'record-list'
          ? networkRecords(field, changes[field.id], before[key], options.allowPublishedEquals)
          : settingValue(field, changes[field.id], before[key], selected?.settings, baseline.accounts);
      }
    }
    for (const key of directorySettings.get(page) ?? []) {
      const path = target[key];
      if (keys.includes(key) && typeof path === 'string' && path && path !== before[key])
        await validateDirectory(path, key !== 'FallbackFontPath');
    }
    if (page === 'network' && keys.includes('CertificatePath') && typeof target.CertificatePath === 'string'
        && target.CertificatePath && target.CertificatePath !== before.CertificatePath) {
      await paths(baseline).validateFile({ kind: 'file-picker', id: 'CertificatePath' }, target.CertificatePath);
      if (forms.get(page)?.snapshot !== baseline) throw Error('configuration-changed');
    }
    if (user) return commitForm(page, baseline,
      () => (review?.write ?? request)('Users/' + id + '/' + part, { method: 'POST', body: JSON.stringify(target) }),
      async () => {
        const state = await loadPage(page, presentation);
        const account = settingsRecord(state.baselineSnapshot.record);
        if (account.Name !== record.Name || (account.Id == null) !== (record.Id == null)) throw Error('configuration-unverified');
        const saved = settingsRecord(account[part]);
        for (const key of grants) verifyAccess(key, target[key], saved[key]);
        for (const key of direct) {
          if (policy && (key === 'MaxParentalRating' || key === 'MaxParentalSubRating') && target[key] === null && saved[key] == null) continue;
          if (!policy && options.shortLibraryLanguages && (key === 'AudioLanguagePreference' || key === 'SubtitleLanguagePreference')) {
            if (languageOrder(saved[key]).join(',') !== target[key]) throw Error('configuration-unverified');
          } else if (policy && key === 'AccessSchedules') {
            if (!sameSetting(scheduleIntervals(target[key], page.slice(5)), scheduleIntervals(saved[key], page.slice(5)))) {
              throw Error('configuration-unverified');
            }
          } else verifySettings(target, saved, [key]);
        }
        return state;
      });
    if (libraries.owns(page)) {
      const send = libraries.prepareSave(baseline, latest.baselineSnapshot, target, changes, review);
      return commitForm(page, baseline, send, async () => {
        const state = await confirmSettings(target, direct);
        libraries.verify(latest.baselineSnapshot, changes, state.baselineSnapshot);
        return state;
      });
    }
    const edited = direct;
    return commitForm(page, baseline, async () => {
      if (type === 'plugin' || type === 'html') return savePlugin(target);
      const document = page === 'trickplay' ? { ...settingsRecord(latest.baselineSnapshot.document), TrickplayOptions: target }
        : page === 'network' && options.inlineNetwork
        ? options.inlineNetwork.merge(settingsRecord(latest.baselineSnapshot.document), target, edited)
        : target;
      if (review) await review.commit(document);
      else await post(settingsPath(page), document);
    }, () => confirmSettings(target, edited));
  }

  return {
    loadAdminState,
    /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['readAdminImage']>} */
    async readAdminImage(baseline, fieldId) {
      if (typeof baseline.page !== 'string') throw new Error('forbidden');
      const owner = metadata.owns(baseline.page) ? metadata : baseline.page.startsWith('user:') ? accounts
        : baseline.page === 'Branding' ? branding : manager.owns(baseline.page) ? manager : undefined;
      if (!owner) throw new Error('forbidden');
      const image = await owner.readImage(resolveForm(baseline), fieldId);
      resolveForm(baseline);
      return image;
    },
    /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['browseAdminDirectory']>} */
    async browseAdminDirectory(baseline, fieldId, parent) {
      const grant = baseline;
      baseline = resolveForm(grant);
      if (typeof baseline.page !== 'string') throw new Error('forbidden');
      const liveFile = baseline.page === 'live-sources';
      const file = liveFile || baseline.page === 'network' && fieldId === 'CertificatePath';
      if (liveFile) live.fileField(baseline, fieldId);
      else if (libraries.owns(baseline.page)) {
        if (fieldId !== 'libraryPath' || baseline.page.endsWith(':refresh') || baseline.page.includes(':type:')) throw new Error('forbidden');
      } else if ((!file && !directorySettings.get(baseline.page)?.includes(fieldId))
        || baseline.destinations instanceof Map && baseline.destinations.has(fieldId)
        || baseline.page === 'encoding' && options.encodingFields && !options.encodingFields.some(field => field.id === fieldId && field.kind === 'directory-picker')
        || !Object.prototype.hasOwnProperty.call(settingsRecord(baseline.record), fieldId)) throw new Error('forbidden');
      const entries = await paths(baseline).list({ id: fieldId, kind: file ? 'file-picker' : 'directory-picker' }, parent);
      resolveForm(grant);
      if (liveFile) live.fileField(baseline, fieldId);
      return entries;
    },
    /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['readAdminResource']>} */
    async readAdminResource(baseline, reference, kind) {
      if (typeof baseline.page !== 'string' || !baseline.page.startsWith('html:')) throw new Error('forbidden');
      const grant = baseline;
      baseline = resolveForm(baseline);
      const endpoint = new URL('web/ConfigurationPage', root);
      const target = new URL(reference, endpoint);
      const name = target.searchParams.get('name');
      if (!name || target.origin !== endpoint.origin || target.pathname.toLowerCase() !== endpoint.pathname.toLowerCase()
        || typeof baseline.pluginId !== 'string' || !adminGuid.test(baseline.pluginId)
        || !Array.isArray(baseline.resources) || !baseline.resources.includes(name)
        || !(await pageResources(baseline.pluginId, baseline.selection)).some(entry => entry.Name === name)) throw new Error('forbidden');
      resolveForm(grant);
      const response = await pageContent(baseline.pluginId, baseline.selection, name);
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (kind === 'style' ? mime !== 'text/css' : !/^(?:text|application)\/(?:x-)?javascript$/.test(mime ?? '')) {
        await response.body?.cancel();
        throw new Error('unsupported');
      }
      const content = await response.text();
      resolveForm(grant);
      return content;
    },
    /** @param {Readonly<Record<string, unknown>>} changes @param {Readonly<Record<string, unknown>>} baseline */
    async saveAdminState(changes, baseline) {
      if (typeof baseline.page !== 'string') throw new Error('forbidden');
      if (baseline.page !== 'overview') {
        const form = resolveForm(baseline);
        const editor = options.networkEditor;
        if (editor?.page === baseline.page) {
          const grant = { ...baseline };
          const next = await editor.save(form, changes, tr, () => {
            resolveForm(grant);
            const reviewed = forms.get(editor.page);
            forms.delete(editor.page);
            // Only a definitive validation rejection can reopen this grant.
            return () => { if (reviewed && !forms.has(editor.page)) forms.set(editor.page, reviewed); };
          });
          if (forms.has(editor.page)) throw Error('configuration-changed');
          return publish(next);
        }
        return savePage(baseline.page, form, changes, form.presentation === 'form' ? 'form' : undefined);
      }
      const grant = { ...baseline };
      const form = resolveForm(grant);
      const keys = Object.keys(changes);
      if (!keys.length) return loadAdminState();
      if (extension && keys.some(extension.accepts)) {
        if (!keys.every(extension.accepts)) throw new Error('forbidden');
        await extension.save(changes, form.storage);
      } else {
        const proposal = { ...changes };
        const review = await options.reviewConfiguration?.('System/Configuration');
        const latest = settingsRecord(review ? review.document : await get('System/Configuration'));
        const original = /** @type {Readonly<Record<string, unknown>>} */ (form.configuration);
        for (const key of keys) {
          const field = serverFields.find(field => field.id === key);
          if (!field || !Object.prototype.hasOwnProperty.call(original, key) || !Object.prototype.hasOwnProperty.call(latest, key)) throw new Error('forbidden');
          if (JSON.stringify(original[key]) !== JSON.stringify(latest[key])) throw new Error('configuration-changed');
          const value = proposal[key];
          if (field.kind === 'switch' ? typeof value !== 'boolean' : typeof value !== 'string' || !value.trim()) throw new Error('response');
          latest[key] = value;
        }
        return commitForm('overview', form, () => review ? review.commit(latest) : post('System/Configuration', latest), async () => {
          const state = await loadOverview();
          verifySettings(proposal, settingsRecord(state.baselineSnapshot.configuration), keys);
          return state;
        });
      }
      return loadAdminState();
    },
    /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['performAdminAction']>} */
    async performAdminAction(action, values, baseline, operation) {
      if (typeof baseline?.page === 'string' && extension?.pages?.owns(baseline.page)) {
        return extension.pages.act(action, values, resolveForm(baseline), tr);
      }
      if (typeof baseline?.page === 'string' && copy?.owns(baseline.page)) return copy.act(action, values, resolveForm(baseline));
      if (typeof baseline?.page === 'string' && metadata.owns(baseline.page)) {
        return metadata.act(baseline.page, action, values, resolveForm(baseline));
      }
      if (typeof baseline?.page === 'string' && manager.owns(baseline.page)) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return manager.act(action, { ...values }, snapshot, consume, operation);
      }
      if (typeof baseline?.page === 'string' && libraries.owns(baseline.page)) {
        if (baseline.page.endsWith(':refresh')) {
          const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
          return libraries.act(action, { ...values }, snapshot, consume);
        }
        return libraries.act(action, values, resolveForm(baseline));
      }
      if (typeof baseline?.page === 'string' && (baseline.page === 'users' || baseline.page.startsWith('user:'))) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return accounts.act(action, { ...values }, snapshot, consume, operation?.signal);
      }
      if (baseline?.page === 'Branding' && branding) return branding.act(action, values, resolveForm(baseline), () => resolveForm(baseline));
      if (baseline?.page === 'devices' || typeof baseline?.page === 'string' && baseline.page.startsWith('device:')) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return clients.act(action, { ...values }, snapshot, consume);
      }
      if (baseline?.page === 'sessions') {
        return clients.act(action, values, resolveForm(baseline), () => resolveForm(baseline));
      }
      if (typeof baseline?.page === 'string' && baseline.page.startsWith('viewers:')) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return clients.viewers.act(action, values, snapshot, consume);
      }
      if (baseline?.page === 'keys') {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return keys.act(action, { ...values }, snapshot, consume);
      }
      if (baseline?.page === 'live-sources' || baseline?.page === 'live-discover') {
        const snapshot = resolveForm(baseline);
        return live.act(action, values, snapshot, paths(snapshot));
      }
      if (stations && typeof baseline?.page === 'string' && baseline.page.startsWith(stations.details)) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        const view = channelEditors.get(snapshot);
        if (!view) throw Error('configuration-changed');
        return view.act(action, { ...values }, consume);
      }
      if (typeof baseline?.page === 'string' && baseline.page.startsWith('live-lineup:')) return live.lineups.act(action, values, baseline);
      if (typeof baseline?.page === 'string' && baseline.page.startsWith('live-map:')) return live.mappings.act(action, values, baseline);
      if (baseline?.page === 'system') {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return system.act(action, snapshot, consume);
      }
      if (typeof baseline?.page === 'string' && baseline.page.startsWith('task:')) {
        const { snapshot, consume } = reviewedAction({ ...baseline }, action, values);
        return schedule.act(action, { ...values }, snapshot, consume);
      }
      if (baseline?.page === 'overview') {
        const grant = { ...baseline }, inputs = { ...values };
        const { snapshot, consume } = reviewedAction(grant, action, inputs);
        if (action === 'createBackup' || action === 'restoreBackup' || action === 'copyBackup') return backup.act(action, inputs, snapshot, consume);
        if (extension?.act && snapshot.storage) {
          const result = await extension.act(action, snapshot.storage, tr);
          resolveForm(grant);
          if (result) return result;
        }
      }
      if (baseline !== undefined) throw new Error('forbidden');
      return backup.act(action, { ...values });
    },
  };
}

/** Route only item pages. Each editor verifies its own grant on every use.
 * @param {AdminRequest} request @param {string} root @param {string} currentUser @param {boolean} [selfPolicy]
 * @param {{linked?: boolean, reviewDeletion?: ReviewConfiguration}} [options]
 * @returns {Required<Pick<import('../plugin-sdk/src/index.ts').SourceSession, 'loadItemAdminState' | 'performAdminAction'>>} */
export function itemOperations(request, root, currentUser, selfPolicy = false, options = {}) {
  const editor = adminOperations(request, root, { currentUser, metadataFormat: options.linked ? 'linked' : 'item',
    itemOnly: true, selfPolicy, reviewDeletion: options.reviewDeletion });
  /** @param {unknown} page */
  const supported = page => typeof page === 'string' && (page.startsWith(managePrefix) || page.startsWith(deletePrefix)
    || page.startsWith(subtitlePrefix) || !options.linked && page.startsWith(lyricPrefix));
  return {
    async loadItemAdminState(page, presentation, locale, formats) {
      if (!supported(page)) throw new Error('forbidden');
      return editor.loadAdminState(page, presentation, locale, formats);
    },
    async performAdminAction(action, values, baseline, operation) {
      if (!supported(baseline?.page)) throw new Error('forbidden');
      return editor.performAdminAction(action, values, baseline, operation);
    },
  };
}

/**
 * @param {string} name
 * @param {string} address
 * @param {string} token
 * @param {import('../plugin-sdk/src/index.ts').ScopedStorage} storage
 * @param {(credential: () => string) => AdminRequest} transport
 * @param {(request: AdminRequest, serverId: string) => ReturnType<typeof adminOperations>} operations
 * @param {string} [storedServerId]
 * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceSession & { accountKind: 'admin-api-key', playable: false }>}
 */
export async function connectAdminKey(name, address, token, storage, transport, operations, storedServerId) {
  const lifetime = new AbortController();
  const anonymous = transport(() => '');
  const signed = transport(() => token);
  const open = () => { if (lifetime.signal.aborted) throw Error('unauthorized'); };
  /** @param {import('../plugin-sdk/src/index.ts').SourceRequestInit} [init] */
  const options = init => ({ ...init, signal: AbortSignal.any([lifetime.signal, init?.signal ?? AbortSignal.timeout(init?.timeoutMs ?? 20_000)]) });
  async function identify() {
    const info = await (await anonymous('System/Info/Public', options())).json();
    if (typeof info?.Id !== 'string' || !info.Id) throw Error('response');
    return /** @type {string} */ (info.Id);
  }
  const serverId = storedServerId ?? await identify();
  if (!serverId || typeof serverId !== 'string') throw Error('response');
  let verified = false;
  async function verify() {
    // Restoring an offline slot does not contact the server. Check identity before
    // sending a stored credential to an address that may have changed owners.
    if (storedServerId && await identify() !== serverId) throw Error('identity-mismatch');
    open();
    const permitted = await signed('Auth/Keys', options());
    await permitted.body?.cancel();
    open();
    verified = true;
  }
  if (!storedServerId) {
    await verify();
    await storage.set('admin-key', JSON.stringify({ address, token, serverId }));
  }
  /** @type {Promise<void> | undefined} */
  let verifying;
  const admin = operations(async (path, init) => {
    open();
    if (!verified) await (verifying ??= verify().finally(() => { verifying = undefined; }));
    open();
    const response = await signed(path, options(init));
    open();
    return response;
  }, serverId);
  function dispose() { lifetime.abort(); }
  return { serverId, serverName: name + ' (' + new URL(address).host + ')', address,
    accountKind: 'admin-api-key', playable: false, ...admin, dispose, async signOut() {
      dispose();
      // The key belongs to its owner. Disconnect only this local credential, never revoke it on the server.
      if (await storage.get('admin-key') === JSON.stringify({ address, token, serverId })) await storage.delete('admin-key');
    } };
}
