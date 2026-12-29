import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin, type RawPluginModuleExports } from '@mediamanager/host-core';
import { isolatedSourceModule, providerAccess, type SourceAccess, type SourceInstance } from '@mediamanager/host-core/source-runtime';
import { openProvider } from './provider-instance';
import { validatePluginManifest, type HostCapability, type PluginManifest, type SourcePlugin,
  type SourcePluginConnectContext, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';

const manifestModules = import.meta.glob<Record<string, unknown>>(
  '../../../packages/plugins/*/manifest.json',
  { eager: true, import: 'default' },
);

declare const __MM_PROGRAMS__: Record<string, { file: string; exports: readonly string[]; pages: Record<string, string> }>;

export function providesPluginMethod(id: string, method: keyof RawPluginModuleExports) {
  return __MM_PROGRAMS__[id]?.exports.includes(method) === true;
}

export function installedPlaybackPackages() {
  // Depth descriptors are packaged in their own catalog, separate from the provider workers.
  return Object.values(manifestModules).filter(manifest => typeof manifest.id === 'string'
    && (manifest.slot === 'spatial-depth' || !!__MM_PROGRAMS__[manifest.id]?.file)).map(manifest => ({ manifest }));
}

/** Workspaces run in their own window-owned workers, outside the library worker. */
export function discoverWorkspaces(load: (file: string) => NonNullable<RawPluginModuleExports['openWorkspace']>) {
  const entries: RawDiscoveredPlugin[] = [];
  for (const manifest of Object.values(manifestModules)) {
    if (manifest.slot !== 'workspace' || typeof manifest.id !== 'string') continue;
    const program = __MM_PROGRAMS__[manifest.id];
    if (!program?.exports.includes('openWorkspace')) continue;
    entries.push({ manifest, loadModule: async () => ({ openWorkspace: load(program.file) }),
      async readTextAsset(name) {
        const file = program.pages[name];
        if (!file || !/^assets\/page-[a-f0-9]{64}\.txt$/.test(file)) throw Error('Unknown page asset');
        const response = await fetch(new URL(file, document.baseURI), { redirect: 'error' });
        if (!response.ok) throw Error('Missing page asset');
        const data = await response.arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        if (file !== 'assets/page-' + Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') + '.txt') {
          throw Error('Page asset verification failed');
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(data);
      } });
  }
  return entries;
}

export function detectWebHostCapabilities(nativeTransport = false): ReadonlySet<HostCapability> {
  const caps = new Set<HostCapability>();
  if (nativeTransport) caps.add('rawHttpHeaders');
  if (typeof WebGL2RenderingContext !== 'undefined') caps.add('webgl2');
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) caps.add('webgpu');
  return caps;
}

export const hasExtractorPackages = Object.values(manifestModules).some(manifest =>
  Array.isArray(manifest.requiredHostCapabilities) && manifest.requiredHostCapabilities.includes('sidecarProcess'));

interface Extractors {
  allowed: ReadonlySet<string>;
  extract(request: { pluginId: string; base: string; url: string }, signal: AbortSignal): Promise<Record<string, unknown>>;
}

/** Keep executable entries lazy. The registry validates manifests and gates each slot. */
export function discoverPluginEntries(extractors?: Extractors): RawDiscoveredPlugin[] {
  const raw: RawDiscoveredPlugin[] = [];
  for (const manifest of Object.values(manifestModules)) {
    const program = typeof manifest?.id === 'string' ? __MM_PROGRAMS__[manifest.id] : undefined;
    if (!program?.file) continue;
    const checked = validatePluginManifest(manifest);
    if (!checked.valid || checked.manifest.slot === 'workspace') continue;
    if (checked.manifest.slot === 'source') {
      const { id, requiredHostCapabilities } = checked.manifest;
      const needsExtractor = requiredHostCapabilities?.includes('sidecarProcess');
      if (needsExtractor && !extractors?.allowed.has(id)) continue;
      const module = isolatedSourceModule(checked.manifest, (access, context) => openProvider(program.file, access, context,
        needsExtractor && extractors ? (url, signal) => extractors.extract({
          pluginId: id, base: access.primary ?? '', url,
        }, signal) : undefined));
      raw.push({ manifest, loadModule: async () => module });
      continue;
    }
    const modules = new WeakMap<AbortSignal, RawPluginModuleExports>();
    raw.push({ manifest, async loadModule(signal) {
      if (!signal) throw Error('forbidden');
      let module = modules.get(signal);
      if (!module) {
        module = effectModule(checked.manifest, program, signal);
        modules.set(signal, module);
      }
      return module;
    } });
  }
  return raw;
}

export function discoverSourcePlugins(capabilities: ReadonlySet<HostCapability> = detectWebHostCapabilities(),
  extractors?: Extractors): SourcePlugin[] {
  const availableHostCapabilities = new Set(capabilities);
  if (extractors?.allowed.size) availableHostCapabilities.add('sidecarProcess');
  return buildDiscoveredSourcePlugins(discoverPluginEntries(extractors), { availableHostCapabilities });
}

function effectModule(manifest: PluginManifest, program: { file: string; exports: readonly string[] },
  lifetime: AbortSignal): RawPluginModuleExports {
  const local: SourceAccess = { authorize: () => false, inSlot: () => false };
  let filters: SourceInstance | undefined;
  async function invoke<T>(name: string, args: unknown[], context?: SourcePluginConnectContext,
    values: SourcePluginFieldValues = {}): Promise<T> {
    if (lifetime.aborted) throw Error('closed');
    const access = context ? providerAccess(manifest, values, context) : local;
    // The crop detector retains its own small edge history for this playback. Descriptors
    // and network lookups get a fresh heap with only the caller's storage and HTTP grants.
    const retain = manifest.slot === 'playback-filter';
    if (filters?.lifetime.aborted) filters = undefined;
    const instance = filters ?? openProvider(program.file, access, context);
    if (!filters) {
      const stop = () => { void instance.close(); };
      lifetime.addEventListener('abort', stop, { once: true });
      instance.lifetime.addEventListener('abort', () => lifetime.removeEventListener('abort', stop), { once: true });
      if (retain) filters = instance;
    }
    const info = context && { address: access.primary, locale: context.locale, deviceId: context.deviceId, appVersion: context.appVersion };
    try { return await instance.call<T>('effect', name, args, info); }
    finally { if (!retain) await instance.close(); }
  }
  const methods: RawPluginModuleExports = {
    findDanmakuMatches: (fp, context, values, method) => invoke('findDanmakuMatches', [fp, values, method], context, values),
    fetchDanmakuComments: (fp, context, values, match) => invoke('fetchDanmakuComments', [fp, values, match], context, values),
    filterDanmakuComments: (comments, rules) => invoke('filterDanmakuComments', [comments, rules]),
    listVideoShaderPasses: (values, context) => invoke('listVideoShaderPasses', [values], context, values),
    describeVideoMask: (values, context) => invoke('describeVideoMask', [values], context, values),
    listPlaybackFilters: () => invoke('listPlaybackFilters', []),
    detectPlaybackCrop: (preset, profile) => invoke('detectPlaybackCrop', [preset, profile]),
  };
  return Object.fromEntries(Object.entries(methods).filter(([name]) => program.exports.includes(name)));
}
