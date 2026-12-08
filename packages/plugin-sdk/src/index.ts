export type PluginSlot = 'source' | 'danmaku' | 'video-mask' | 'spatial-depth' | 'video-shader';

export type HostCapability =
  | 'rawHttpHeaders'
  | 'sidecarProcess'
  | 'vulkanFp16'
  | 'tfliteGpu'
  | 'webgl2'
  | 'webgpu'
  | 'crossSourceSyncHub'
  | 'localFilesystem';

export type SourceDomainCapability =
  | 'catalog'
  | 'metadata'
  | 'search'
  | 'playback'
  | 'vfs'
  | 'urlResolver'
  | 'streamExtractor'
  | 'qualitySelection'
  | 'liveTvDvr'
  | 'reader'
  | 'syncPlay'
  | 'userState'
  | 'crossSourceSyncHub'
  | 'declarativeAdmin';

export type SourcePluginErrorCode = 'address' | 'unauthorized' | 'forbidden' | 'unsupported' | 'response' | 'request';

export type SourcePluginFieldValues = Readonly<Record<string, string | number | boolean | undefined>>;

export interface SourcePluginConnectContext {
  deviceId: string;
  appVersion: string;
  locale: string;
  storage: ScopedStorage;
}

export interface SourceChapter {
  start: number;
  title: string;
}

export interface SourceMediaVersion {
  id: string;
  name: string;
  duration: number;
  position: number;
  chapters: readonly SourceChapter[];
  container?: string;
  bitrate?: number;
}

export interface SourceCatalogEntry {
  id: string;
  title: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview: string;
  posterUrl?: string;
  duration: number;
  position: number;
  unplayedCount?: number;
  providerIds?: ProviderIds;
}

export interface SourceCatalogPage {
  entries: readonly SourceCatalogEntry[];
  next: number | null;
}

export interface SourceSeasonEntry {
  id: string;
  name: string;
  number?: number;
  unplayedCount?: number;
}

export interface SourceSeriesDetail {
  id: string;
  title: string;
  year?: number;
  premiereDate?: string;
  overview: string;
  unplayedCount?: number;
  providerIds?: ProviderIds;
  seasons: readonly SourceSeasonEntry[];
}

export interface SourceEpisodeEntry {
  id: string;
  title: string;
  seriesId?: string;
  seriesName: string;
  seasonId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  overview: string;
  duration: number;
  position: number;
  played: boolean;
}

export interface SourceNextUpPage {
  entries: readonly SourceEpisodeEntry[];
  next: number | null;
}

export interface SourceVideoDetail {
  id: string;
  type: 'movie' | 'episode';
  title: string;
  year?: number;
  overview: string;
  duration: number;
  position: number;
  seriesId?: string;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  providerIds?: ProviderIds;
  versionId: string;
  chapters: readonly SourceChapter[];
  versions: readonly SourceMediaVersion[];
}

export interface SourceExternalSubtitle {
  index: number;
  url: string;
  format: 'vtt' | 'srt' | 'ass' | 'ssa' | 'sup' | 'mks';
  title?: string;
  language?: string;
  isDefault: boolean;
  isForced: boolean;
}

export interface SourceAudioTrack {
  index: number;
  title?: string;
  language?: string;
}

export interface SourcePreparedStream {
  id: string;
  url: string;
  contentType?: string;
  extension?: string;
  hasAudio: boolean;
  audioIndices: readonly number[];
  subtitleIndices: readonly number[];
  audioIndex?: number;
  audioTracks: readonly SourceAudioTrack[];
  externalSubtitles: readonly SourceExternalSubtitle[];
  playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode';
  isHls: boolean;
  qualities: readonly QualityOption[];
  selectedQualityId: string;
}

export interface SourcePrepareOptions {
  mediaSourceId?: string;
  maxBitrate?: number;
  audioStreamIndex?: number;
}

export type SourceAccountKind = 'user' | 'admin-api-key' | 'anonymous';

export interface SourceVfsEntry {
  path: string;
  name: string;
  kind: 'directory' | 'file';
  size?: number;
  mimeType?: string;
  modifiedAt?: string;
}

export interface SourceBookManifest {
  id: string;
  title: string;
  format: 'epub' | 'cbz' | 'cbr' | 'pdf';
  url: string;
  pageCount?: number;
}

export interface SourceChannelEntry {
  id: string;
  number?: string;
  name: string;
  streamUrl?: string;
  logoUrl?: string;
  currentProgramTitle?: string;
}

export interface SourceSession {
  readonly serverId: string;
  readonly serverName: string;
  readonly address?: string;
  readonly userId?: string;
  readonly username?: string;
  readonly playable: boolean;
  readonly accountKind?: SourceAccountKind;
  readonly isApiKeyAdmin?: boolean;
  readonly deliveryModes?: readonly StreamDeliveryMode[];
  browseMovies?(search: string, offset: number, resumeOnly?: boolean): Promise<SourceCatalogPage>;
  browseSeries?(search: string, offset: number): Promise<SourceCatalogPage>;
  seriesSeasons?(seriesId: string): Promise<SourceSeriesDetail>;
  seasonEpisodes?(seriesId: string, seasonId?: string): Promise<readonly SourceEpisodeEntry[]>;
  nextUp?(offset: number): Promise<SourceNextUpPage>;
  details?(itemId: string, selectedVersionId?: string): Promise<SourceVideoDetail>;
  prepare?(
    itemId: string,
    position: number,
    supported: readonly string[],
    useDecoder?: boolean,
    options?: SourcePrepareOptions,
  ): Promise<SourcePreparedStream>;
  refreshStream?(sessionId: string): Promise<SourcePreparedStream>;
  listDirectory?(virtualPath: string): Promise<readonly SourceVfsEntry[]>;
  bookManifest?(itemId: string): Promise<SourceBookManifest>;
  listChannels?(offset?: number): Promise<readonly SourceChannelEntry[]>;
  update?(
    sessionId: string,
    event: 'start' | 'progress' | 'stop',
    position: number,
    paused: boolean,
    tracks?: { audio?: number; subtitle?: number },
  ): Promise<void>;
  signOut(): Promise<void>;
}

export interface SourcePlugin {
  readonly manifest: PluginManifest;
  connect(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<SourceSession>;
}

export interface DanmakuComment {
  timeSeconds: number;
  text: string;
  mode?: 'scroll' | 'top' | 'bottom';
  color?: string;
}

export interface DanmakuPlugin {
  readonly manifest: PluginManifest;
  fetchComments(fingerprint: {
    title: string;
    durationSeconds?: number;
    prefixMd5?: string;
    seasonNumber?: number;
    episodeNumber?: number;
  }, context: SourcePluginConnectContext): Promise<readonly DanmakuComment[]>;
}

export interface DeclarativeGpuPlugin {
  readonly manifest: PluginManifest;
  readonly modelAsset?: string;
  readonly shaderAssets?: readonly string[];
}

export type MediaDomain = 'movie' | 'series' | 'episode' | 'album' | 'track' | 'book' | 'photo' | 'channel';

export interface ProviderIds {
  tmdb?: string;
  imdb?: string;
  tvdb?: string;
  musicbrainz?: string;
  anilist?: string;
}

export interface QualityOption {
  id: string;
  label: string;
  bitrate?: number;
  width?: number;
  height?: number;
  codec?: string;
  original: boolean;
  auto?: boolean;
}

export type StreamDeliveryMode = 'server' | 'proxy-via-server' | 'redirect-302' | 'redirect-proxy';

export type UiFieldKind =
  | 'text'
  | 'secret'
  | 'number'
  | 'switch'
  | 'select'
  | 'multiselect'
  | 'key-value-table'
  | 'path-rules'
  | 'directory-picker'
  | 'status-card'
  | 'danger-action'
  | 'rule-io'
  | 'sandbox-html-link';

export interface UiSchemaOption {
  value: string;
  label: string;
  labelKey?: string;
}

export interface UiSchemaField {
  id: string;
  kind: UiFieldKind;
  label: string;
  labelKey?: string;
  description?: string;
  descriptionKey?: string;
  required?: boolean;
  format?: 'url';
  autocomplete?: 'username' | 'current-password';
  min?: number;
  max?: number;
  step?: number;
  options?: readonly UiSchemaOption[];
  confirmMessage?: string;
  confirmMessageKey?: string;
  defaultValue?: unknown;
}

export interface UiSchemaSection {
  id: string;
  title: string;
  titleKey?: string;
  fields: readonly UiSchemaField[];
}

export interface UiSchemaDocument {
  version: 1;
  sections: readonly UiSchemaSection[];
  i18n?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  slot: PluginSlot;
  entry?: string;
  defaultEnabled?: boolean;
  sourceCapabilities?: readonly SourceDomainCapability[];
  requiredHostCapabilities?: readonly HostCapability[];
  assets?: readonly string[];
  uiSchema?: UiSchemaDocument;
}

export interface ScopedStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
}

const VALID_SLOTS = new Set<string>(['source', 'danmaku', 'video-mask', 'spatial-depth', 'video-shader']);
const VALID_HOST_CAPS = new Set<string>([
  'rawHttpHeaders', 'sidecarProcess', 'vulkanFp16', 'tfliteGpu', 'webgl2', 'webgpu', 'crossSourceSyncHub', 'localFilesystem',
]);
const VALID_SOURCE_CAPS = new Set<string>([
  'catalog', 'metadata', 'search', 'playback', 'vfs', 'urlResolver', 'streamExtractor',
  'qualitySelection', 'liveTvDvr', 'reader', 'syncPlay', 'userState', 'crossSourceSyncHub', 'declarativeAdmin',
]);
const VALID_UI_KINDS = new Set<string>([
  'text', 'secret', 'number', 'switch', 'select', 'multiselect', 'key-value-table',
  'path-rules', 'directory-picker', 'status-card', 'danger-action', 'rule-io', 'sandbox-html-link',
]);
const PORTABLE_ENTRY_EXT = /\.(?:mjs|js)$/i;
const PORTABLE_ASSET_EXT = /\.(?:js|mjs|json|tflite|onnx|ncnn|param|bin|glsl|wgsl|vert|frag|comp)$/i;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;

function isSafeRelativePath(path: string): boolean {
  if (!path || /[\x00-\x1f\x7f?#\\]/.test(path)) return false;
  if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  const parts = path.split('/');
  return parts.every(part => part !== '' && part.trim() === part && part !== '.' && part !== '..');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateUiSchema(input: unknown): { valid: true; schema: UiSchemaDocument } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainRecord(input)) return { valid: false, errors: ['UI schema must be an object.'] };
  const doc = input;
  if (doc.version !== 1) errors.push('UI schema version must be 1.');
  if (!Array.isArray(doc.sections) || !doc.sections.length) {
    errors.push('UI schema must contain at least one section.');
  } else {
    const sectionIds = new Set<string>();
    const fieldIds = new Set<string>();
    for (const rawSection of doc.sections) {
      if (!isPlainRecord(rawSection)) { errors.push('Section must be an object.'); continue; }
      const section = rawSection;
      if (typeof section.id !== 'string' || !section.id.trim()) errors.push('Section requires a non-empty id.');
      else if (sectionIds.has(section.id)) errors.push(`Duplicate section id: ${section.id}`);
      else sectionIds.add(section.id);
      if (typeof section.title !== 'string' || !section.title.trim()) errors.push(`Section ${String(section.id)} requires a title.`);
      if (!Array.isArray(section.fields)) { errors.push(`Section ${String(section.id)} requires a fields array.`); continue; }
      for (const rawField of section.fields) {
        if (!isPlainRecord(rawField)) { errors.push('Field must be an object.'); continue; }
        const field = rawField;
        if (typeof field.id !== 'string' || !field.id.trim()) errors.push('Field requires a non-empty id.');
        else if (fieldIds.has(field.id)) errors.push(`Duplicate field id: ${field.id}`);
        else fieldIds.add(field.id);
        if (typeof field.kind !== 'string' || !VALID_UI_KINDS.has(field.kind)) {
          errors.push(`Unsupported UI field kind: ${String(field.kind)}`);
        }
        if (typeof field.label !== 'string' || !field.label.trim()) errors.push(`Field ${String(field.id)} requires a label.`);
        if (field.kind === 'select' || field.kind === 'multiselect' || field.options !== undefined) {
          if (!Array.isArray(field.options) || ((field.kind === 'select' || field.kind === 'multiselect') && !field.options.length)) {
            errors.push(`Field ${String(field.id)} requires non-empty options.`);
          } else {
            const optionValues = new Set<string>();
            for (const rawOption of field.options) {
              if (!isPlainRecord(rawOption) || typeof rawOption.value !== 'string' || !rawOption.value.trim()
                || typeof rawOption.label !== 'string' || !rawOption.label.trim()) {
                errors.push(`Field ${String(field.id)} contains an invalid option entry.`);
                continue;
              }
              if (rawOption.labelKey !== undefined && (typeof rawOption.labelKey !== 'string' || !rawOption.labelKey.trim())) {
                errors.push(`Field ${String(field.id)} option ${rawOption.value} has an invalid labelKey.`);
              }
              if (optionValues.has(rawOption.value)) {
                errors.push(`Field ${String(field.id)} contains duplicate option value: ${rawOption.value}`);
              } else {
                optionValues.add(rawOption.value);
              }
            }
          }
        }
        if (field.format !== undefined && field.format !== 'url') {
          errors.push(`Unsupported field format: ${String(field.format)}`);
        }
        if (field.autocomplete !== undefined && field.autocomplete !== 'username' && field.autocomplete !== 'current-password') {
          errors.push(`Unsupported field autocomplete: ${String(field.autocomplete)}`);
        }
        if (field.kind === 'danger-action' && (typeof field.confirmMessage !== 'string' || !field.confirmMessage.trim())) {
          errors.push(`Danger action ${String(field.id)} requires a confirmMessage.`);
        }
      }
    }
  }
  if (doc.i18n !== undefined) {
    if (!isPlainRecord(doc.i18n)) {
      errors.push('UI schema i18n must be an object mapping locale tags to message maps.');
    } else {
      for (const [locale, table] of Object.entries(doc.i18n)) {
        if (!locale.trim() || !isPlainRecord(table)) {
          errors.push(`UI schema i18n entry for ${locale} must be a string map.`);
          continue;
        }
        for (const [msgKey, msgVal] of Object.entries(table)) {
          if (!msgKey.trim() || typeof msgVal !== 'string') {
            errors.push(`UI schema i18n entry ${locale}.${msgKey} must be a string.`);
          }
        }
      }
    }
  }
  return errors.length ? { valid: false, errors } : { valid: true, schema: doc as unknown as UiSchemaDocument };
}

export function validatePluginManifest(input: unknown): { valid: true; manifest: PluginManifest } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainRecord(input)) return { valid: false, errors: ['Manifest must be an object.'] };
  const raw = input;
  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id)) errors.push('Manifest id must be lowercase kebab-case (3–64 chars).');
  if (typeof raw.name !== 'string' || !raw.name.trim()) errors.push('Manifest requires a non-empty name.');
  if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) errors.push('Manifest version must follow semver.');
  if (typeof raw.slot !== 'string' || !VALID_SLOTS.has(raw.slot)) errors.push(`Unsupported plugin slot: ${String(raw.slot)}`);
  if (raw.defaultEnabled !== undefined && typeof raw.defaultEnabled !== 'boolean') {
    errors.push('Manifest defaultEnabled must be a boolean.');
  }
  if (raw.entry !== undefined) {
    if (typeof raw.entry !== 'string' || !isSafeRelativePath(raw.entry) || !PORTABLE_ENTRY_EXT.test(raw.entry)) {
      errors.push('Manifest entry must be a safe relative .mjs or .js path.');
    }
  } else if (raw.slot === 'source' || raw.slot === 'danmaku') {
    errors.push(`Slot ${String(raw.slot)} requires a portable ES module entry.`);
  }
  if (raw.requiredHostCapabilities !== undefined) {
    if (!Array.isArray(raw.requiredHostCapabilities) || raw.requiredHostCapabilities.some(c => typeof c !== 'string' || !VALID_HOST_CAPS.has(c))) {
      errors.push('Manifest contains unknown requiredHostCapabilities.');
    }
  }
  if (raw.sourceCapabilities !== undefined) {
    if (raw.slot !== 'source') errors.push('sourceCapabilities is only valid for source plugins.');
    else if (!Array.isArray(raw.sourceCapabilities) || raw.sourceCapabilities.some(c => typeof c !== 'string' || !VALID_SOURCE_CAPS.has(c))) {
      errors.push('Manifest contains unknown sourceCapabilities.');
    }
  }
  if (raw.assets !== undefined) {
    if (!Array.isArray(raw.assets)) errors.push('Manifest assets must be an array.');
    else for (const asset of raw.assets) {
      if (typeof asset !== 'string' || !isSafeRelativePath(asset) || !PORTABLE_ASSET_EXT.test(asset)) {
        errors.push(`Non-portable or unsafe plugin asset: ${String(asset)}`);
      }
    }
  }
  if (raw.uiSchema !== undefined) {
    const schemaCheck = validateUiSchema(raw.uiSchema);
    if (!schemaCheck.valid) errors.push(...schemaCheck.errors);
  }
  return errors.length ? { valid: false, errors } : { valid: true, manifest: raw as unknown as PluginManifest };
}

function buildLocaleFallbacks(locale: string): string[] {
  const candidates: string[] = [];
  const push = (tag: string | undefined) => {
    if (tag && !candidates.includes(tag)) candidates.push(tag);
  };
  let canonical = locale.trim().replaceAll('_', '-');
  let parsed: Intl.Locale | undefined;
  try {
    parsed = new Intl.Locale(canonical);
    canonical = parsed.toString();
  } catch {
    // Keep raw normalized tag.
  }
  push(canonical);
  // Progressive BCP-47 subtag stripping (e.g. zh-Hans-CN -> zh-Hans -> zh, sr-Cyrl-RS -> sr-Cyrl -> sr).
  const parts = canonical.split('-').filter(Boolean);
  for (let len = parts.length - 1; len >= 1; len--) {
    push(parts.slice(0, len).join('-'));
  }
  if (parsed) {
    try {
      const max = parsed.maximize();
      if (max.language === 'zh') {
        if (max.script === 'Hant') {
          push('zh-Hant'); push('zh-TW'); push('zh-HK'); push('zh-Hans'); push('zh-CN');
        } else {
          push('zh-Hans'); push('zh-CN'); push('zh-Hant'); push('zh-TW');
        }
      } else if (parsed.script) {
        push(`${parsed.language}-${parsed.script}`);
      }
      push(parsed.language);
    } catch {
      // Ignore maximize failures on exotic subtags.
    }
  }
  push('en-US');
  push('en');
  return candidates;
}

export function resolveSchemaText(
  schema: UiSchemaDocument | undefined,
  key: string | undefined,
  fallback: string,
  locale = 'en-US',
): string {
  if (!schema?.i18n || !key) return fallback;
  const byLower = new Map<string, Readonly<Record<string, string>>>();
  for (const [tag, table] of Object.entries(schema.i18n)) {
    byLower.set(tag.toLowerCase(), table);
  }
  for (const candidate of buildLocaleFallbacks(locale)) {
    const value = schema.i18n[candidate]?.[key] ?? byLower.get(candidate.toLowerCase())?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return fallback;
}

export function checkHostCapabilities(
  manifest: Pick<PluginManifest, 'requiredHostCapabilities'>,
  available: ReadonlySet<HostCapability>,
): { eligible: boolean; missing: HostCapability[] } {
  const missing = (manifest.requiredHostCapabilities ?? []).filter(cap => !available.has(cap));
  return { eligible: missing.length === 0, missing };
}

export interface KeyValueBackend {
  get(fullKey: string): Promise<string | null> | string | null;
  set(fullKey: string, value: string): Promise<void> | void;
  delete(fullKey: string): Promise<void> | void;
  keys(prefix: string): Promise<string[]> | string[];
}

export function createScopedStorage(backend: KeyValueBackend, pluginId: string, instanceSlotId: string): ScopedStorage {
  if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('Invalid pluginId for scoped storage.');
  if (!instanceSlotId || /[:\s]/.test(instanceSlotId)) throw new Error('Invalid instanceSlotId for scoped storage.');
  const prefix = `${pluginId}::${instanceSlotId}::`;
  const qualify = (key: string) => {
    if (!key || key.includes('::')) throw new Error('Invalid storage key.');
    return prefix + key;
  };
  return {
    async get(key) { return await backend.get(qualify(key)); },
    async set(key, value) { await backend.set(qualify(key), value); },
    async delete(key) { await backend.delete(qualify(key)); },
    async listKeys() {
      const fullKeys = await backend.keys(prefix);
      return fullKeys.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    },
  };
}

export function createMemoryBackend(): KeyValueBackend {
  const store = new Map<string, string>();
  return {
    get: key => store.get(key) ?? null,
    set: (key, value) => { store.set(key, value); },
    delete: key => { store.delete(key); },
    keys: prefix => [...store.keys()].filter(k => k.startsWith(prefix)),
  };
}
