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
  'catalog', 'metadata', 'search', 'vfs', 'urlResolver', 'streamExtractor',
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
  if (!path || path.startsWith('/') || path.startsWith('\\') || /^[a-z]:/i.test(path)) return false;
  const parts = path.split(/[\\/]/);
  return parts.every(part => part !== '' && part !== '.' && part !== '..');
}

export function validateUiSchema(input: unknown): { valid: true; schema: UiSchemaDocument } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') return { valid: false, errors: ['UI schema must be an object.'] };
  const doc = input as Record<string, unknown>;
  if (doc.version !== 1) errors.push('UI schema version must be 1.');
  if (!Array.isArray(doc.sections) || !doc.sections.length) {
    errors.push('UI schema must contain at least one section.');
  } else {
    const sectionIds = new Set<string>();
    const fieldIds = new Set<string>();
    for (const rawSection of doc.sections) {
      if (!rawSection || typeof rawSection !== 'object') { errors.push('Section must be an object.'); continue; }
      const section = rawSection as Record<string, unknown>;
      if (typeof section.id !== 'string' || !section.id.trim()) errors.push('Section requires a non-empty id.');
      else if (sectionIds.has(section.id)) errors.push(`Duplicate section id: ${section.id}`);
      else sectionIds.add(section.id);
      if (typeof section.title !== 'string' || !section.title.trim()) errors.push(`Section ${String(section.id)} requires a title.`);
      if (!Array.isArray(section.fields)) { errors.push(`Section ${String(section.id)} requires a fields array.`); continue; }
      for (const rawField of section.fields) {
        if (!rawField || typeof rawField !== 'object') { errors.push('Field must be an object.'); continue; }
        const field = rawField as Record<string, unknown>;
        if (typeof field.id !== 'string' || !field.id.trim()) errors.push('Field requires a non-empty id.');
        else if (fieldIds.has(field.id)) errors.push(`Duplicate field id: ${field.id}`);
        else fieldIds.add(field.id);
        if (typeof field.kind !== 'string' || !VALID_UI_KINDS.has(field.kind)) {
          errors.push(`Unsupported UI field kind: ${String(field.kind)}`);
        }
        if (typeof field.label !== 'string' || !field.label.trim()) errors.push(`Field ${String(field.id)} requires a label.`);
        if ((field.kind === 'select' || field.kind === 'multiselect') && (!Array.isArray(field.options) || !field.options.length)) {
          errors.push(`Field ${String(field.id)} requires non-empty options.`);
        }
        if (field.kind === 'danger-action' && (typeof field.confirmMessage !== 'string' || !field.confirmMessage.trim())) {
          errors.push(`Danger action ${String(field.id)} requires a confirmMessage.`);
        }
      }
    }
  }
  return errors.length ? { valid: false, errors } : { valid: true, schema: doc as unknown as UiSchemaDocument };
}

export function validatePluginManifest(input: unknown): { valid: true; manifest: PluginManifest } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') return { valid: false, errors: ['Manifest must be an object.'] };
  const raw = input as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id)) errors.push('Manifest id must be lowercase kebab-case (3–64 chars).');
  if (typeof raw.name !== 'string' || !raw.name.trim()) errors.push('Manifest requires a non-empty name.');
  if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) errors.push('Manifest version must follow semver.');
  if (typeof raw.slot !== 'string' || !VALID_SLOTS.has(raw.slot)) errors.push(`Unsupported plugin slot: ${String(raw.slot)}`);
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
