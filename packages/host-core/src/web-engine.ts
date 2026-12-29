import type { UiFieldValue, ScopedStorage, WebDataRemoval, WebEngineController, WebEngineProfile, WebEngineTabViewport, WorkspaceDownloadItem, WorkspaceDownloadFile } from '@mediamanager/plugin-sdk';
import type { ScriptProfile } from './web-scripts.ts';
import type { ViewportPolicy } from './web-viewport.ts';
import { createContentFilters, type FilterServices } from './web-filters.ts';
import { languageHeader, languageScript, webLanguages } from './web-languages.ts';
import { browserAgents, validAgent } from './web-agents.ts';
import { createWebProfiles } from './web-profiles.ts';

import type { ViewportBounds } from './web-airspace.ts';
export { HostAirspaceCoordinator, webPresentation, type ViewportBounds, type WebPresentation } from './web-airspace.ts';
export interface CertificateChallenge {
  id: string;
  host: string;
  reason: 'expired' | 'early' | 'revoked' | 'mismatch' | 'invalid';
  fingerprint?: string;
}

type FrameSelection = NonNullable<WebEngineController['setFrameCaptureTarget']>;

export interface WebPlaybackProfile {
  readonly profileId: string;
  readonly ephemeral: boolean;
  readonly signal: AbortSignal;
  storage(pluginId: string): ScopedStorage;
}

export interface WebEngineTransport {
  /** The owning workspace activation, including any borrowed page adapters. */
  signal?: AbortSignal;
  performance?: {
    initialization: string;
    status: NonNullable<WebEngineController['browserPerformance']>;
    idle: NonNullable<WebEngineController['canSleepTab']>;
  };
  request<T>(command: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  storage(slotId: string): ScopedStorage;
  clear(slotId: string): Promise<void>;
  playbackPlugins?: {
    storage(pluginId: string, profileId: string): ScopedStorage;
    clear(pluginId: string, profileId: string): Promise<void>;
  };
  namedProfiles: boolean;
  privateProfiles?: boolean;
  privateWindow?: boolean;
  webExtensions?: boolean;
  defaultContentMode?: 'mobile' | 'desktop';
  nativeUserAgent?: string;
  downloadTargets?: WebEngineController['downloadTargets'];
  dataRemoval?: WebDataRemoval;
  documentScripts?(profile: WebEngineProfile, store: ScopedStorage, lifetime: AbortSignal): Promise<ScriptProfile>;
  viewportPolicy?: ViewportPolicy;
  onFullscreen?(tabId: string, native?: boolean): void;
  frames?: {
    initialization: string;
    inspect(tabId: string): Promise<WebEngineTabViewport['video']>;
    select(...args: [...Parameters<FrameSelection>, operation?: { signal: AbortSignal; mediaKey?: string }]): ReturnType<FrameSelection>;
    close(tabId: string): void;
  };
}

export type SelectedDownload = Readonly<Pick<WorkspaceDownloadItem, 'profileId' | 'id' | 'fileName' | 'receivedBytes'> & {
  revision: string;
  operation: 'play' | 'read' | 'delete';
  signal: AbortSignal;
}>;

export interface ViewportShaderSettings {
  allowSdr: boolean;
  provider: string;
  preset: string;
  values: Record<string, UiFieldValue>;
}

const shaderKey = '@host/video-shaders';
function shaderSettings(value?: Partial<ViewportShaderSettings> | null): ViewportShaderSettings {
  if (typeof value?.allowSdr === 'boolean' && typeof value.provider === 'string' && typeof value.preset === 'string'
      && value.values && typeof value.values === 'object' && !Array.isArray(value.values)) {
    return { allowSdr: value.allowSdr, provider: value.provider, preset: value.provider ? value.preset : '', values: value.values };
  }
  return { allowSdr: false, provider: '', preset: '', values: {} };
}

const key = /^[0-9a-f]{32}$/;
function validId(id: string) { return typeof id === 'string' && key.test(id); }
function hitAddress(value: unknown) {
  if (typeof value !== 'string') return;
  try { return target(value); } catch { return; }
}
function target(value: string) {
  if (typeof value !== 'string' || value.length > 32768 || /[\u0000-\u001f\u007f]/.test(value)) throw Error('Invalid address');
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || /^(tauri|ipc|settings-frame|asset)\.localhost\.*$/i.test(url.hostname)) throw Error('Invalid address');
  return url.href;
}

export interface HostWebEngine extends WebEngineController {
  openTab(input: Parameters<WebEngineController['openTab']>[0], languages?: readonly string[]): Promise<WebEngineTabViewport>;
  setFilterRules?(rulesText: string): Promise<{ ruleCount: number }>;
}

// Private windows can inherit the host's filter and language choices. Their
// edits stay in this activation. The plugin does not get the underlying store.
function privatePreferences(base: ScopedStorage): ScopedStorage {
  const pending = new Map<string, string | null>();
  return {
    async get(key) { return pending.has(key) ? pending.get(key)! : base.get(key); },
    async set(key, value) { pending.set(key, value); },
    async delete(key) { pending.set(key, null); },
    async listKeys() {
      const keys = new Set(await base.listKeys());
      for (const [key, value] of pending) {
        if (value === null) keys.delete(key);
        else keys.add(key);
      }
      return [...keys];
    },
  };
}

/** Grant only SDK operations for the current lifetime. Even an uncooperative
 * provider cannot retain a controller or an opening tab across disable/enable. */
export function bindWebEngine(engine: HostWebEngine, signal: AbortSignal,
  grant: <T>(run: () => Promise<T>) => Promise<T>,
  services: FilterServices & { preferences: ScopedStorage; locale: string; restricted: boolean }): WebEngineController {
  const languages = webLanguages(engine.privateWindow ? privatePreferences(services.preferences) : services.preferences, services.locale);
  const views = new Map<string, string>();
  const release = (id: string) => { void engine.closeTab(id).catch(() => {}); };
  signal.addEventListener('abort', () => {
    for (const id of views.keys()) release(id);
    views.clear();
  }, { once: true });
  const granted: WebEngineController = {
    defaultContentMode: engine.defaultContentMode,
    userAgents: services.restricted ? undefined : engine.userAgents,
    backend: engine.backend, namedProfiles: engine.namedProfiles, privateProfiles: engine.privateProfiles, privateWindow: engine.privateWindow,
    dataRemoval: engine.dataRemoval, downloadTargets: engine.downloadTargets,
    setSitePermissions: (...args) => grant(() => engine.setSitePermissions(...args)),
    listWebDataSites: id => grant(() => engine.listWebDataSites(id)),
    clearWebData: (...args) => grant(() => engine.clearWebData(...args)),
    listProfiles: () => grant(() => engine.listProfiles()),
    ensureProfile: (...args) => grant(() => engine.ensureProfile(...args)),
    deleteProfile: id => grant(async () => {
      await engine.deleteProfile(id);
      for (const [tab, profile] of views) if (profile === id) views.delete(tab);
    }),
    getProfileValue: (...args) => grant(() => engine.getProfileValue(...args)),
    setProfileValue: (...args) => grant(() => engine.setProfileValue(...args)),
    listDownloads: id => grant(() => engine.listDownloads(id)),
    forgetDownload: (...args) => grant(() => engine.forgetDownload(...args)),
    openTab: input => grant(async () => {
      const { tags } = await languages();
      signal.throwIfAborted();
      const view = await engine.openTab(input, tags);
      if (signal.aborted) release(view.tabId);
      else views.set(view.tabId, view.profileId);
      return view;
    }),
    closeTab: id => grant(async () => {
      await engine.closeTab(id);
      views.delete(id);
    }),
    readTab: id => grant(() => engine.readTab(id)),
    navigateTab: (...args) => grant(() => engine.navigateTab(...args)),
    controlTab: (...args) => grant(() => engine.controlTab(...args)),
    hibernateInactiveProfiles: id => grant(async () => {
      await engine.hibernateInactiveProfiles(id);
      for (const [tab, profile] of views) if (profile !== id) views.delete(tab);
    }),
  };
  if (engine.downloadFiles) granted.downloadFiles = (...args) => grant(() => engine.downloadFiles!(...args));
  if (engine.setDomainShields) granted.setDomainShields = (...args) => grant(() => engine.setDomainShields!(...args));
  if (!services.restricted) granted.browserLanguages = tags => grant(() => languages(tags));
  if (!services.restricted && engine.browserPerformance && engine.canSleepTab) {
    granted.browserPerformance = input => grant(() => engine.browserPerformance!(input));
    granted.canSleepTab = (...args) => grant(() => engine.canSleepTab!(...args));
  }
  if (engine.setFilterRules) {
    const state = engine.privateWindow ? { ...services, storage: privatePreferences(services.storage) } : services;
    const filters = createContentFilters(state, signal, text => engine.setFilterRules!(text), languages);
    granted.contentFilters = command => grant(() => filters(command));
  }
  if (!services.restricted && !engine.privateWindow && engine.webExtensions) {
    granted.webExtensions = (...args) => grant(() => engine.webExtensions!(...args));
  }
  if (engine.listUserscripts) granted.listUserscripts = id => grant(() => engine.listUserscripts!(id));
  if (engine.registerUserscript) granted.registerUserscript = (...args) => grant(() => engine.registerUserscript!(...args));
  if (engine.removeUserscript) granted.removeUserscript = (...args) => grant(() => engine.removeUserscript!(...args));
  if (engine.setUserscriptEnabled) granted.setUserscriptEnabled = (...args) => grant(() => engine.setUserscriptEnabled!(...args));
  if (engine.setFrameCaptureTarget) granted.setFrameCaptureTarget = (...args) => grant(() => engine.setFrameCaptureTarget!(...args));
  return Object.freeze(granted);
}

/** A single plugin activation owns this controller and the underlying native stage.
 * The program cannot pick an owner, use another activation's view, or position a child. */
export async function createWebEngine(transport: WebEngineTransport) {
  const policy = transport.viewportPolicy;
  function destination(address: string) {
    const url = target(address);
    if (policy && !policy.accepts(url)) throw Error('Address outside the workspace sites');
    return url;
  }
  function acceptsRecord(site: string) {
    if (!policy) return true;
    try {
      const url = new URL('https://' + site);
      return site === url.hostname && policy.accepts(url.href);
    } catch { return false; }
  }
  const catalog = await createWebProfiles(transport);
  const { signal } = transport;
  signal?.throwIfAborted();
  const { profiles, stores, removing: removalPending } = catalog;
  const tabs = new Map<string, WebEngineTabViewport>();
  const frameRequests = new Map<string, AbortController>();
  function closeFrames(id: string) {
    frameRequests.get(id)?.abort();
    frameRequests.delete(id);
    transport.frames?.close(id);
  }
  const starting = new Set<{ profileId: string; retired: boolean }>();
  const hibernating = new Set<{ active: string }>();
  async function startViewport<T>(profileId: string, open: (check: () => void) => Promise<T>) {
    const life = catalog.current(profileId);
    if ([...hibernating].some(change => change.active !== profileId)) throw Error('Profile is hibernating');
    const operation = { profileId, retired: false };
    starting.add(operation);
    const check = () => {
      life.signal.throwIfAborted();
      if (operation.retired) throw Error('Profile hibernated');
    };
    try { return await life.run(() => open(check)); }
    finally { starting.delete(operation); }
  }
  const challenges = new Map<string, CertificateChallenge>();
  const approved = new Map<string, Set<string>>();
  function warning(view: WebEngineTabViewport) {
    const url = new URL(view.url);
    return url.protocol === 'https:' && approved.get(view.profileId)?.has(url.hostname) || undefined;
  }
  const lastProbe = new Map<string, number>();
  const hits = new Map<string, { page: string; urls: Set<string> }>();
  const deniedDownloads = new Map<string, Set<string>>();
  const scriptProfiles = new Map<string, ScriptProfile>();
  const openingScripts = new Map<string, Promise<ScriptProfile>>();
  async function scripts(id: string) {
    const profile = profiles.get(id), create = transport.documentScripts;
    if (!profile || !create) throw Error('Document scripts unavailable');
    const active = scriptProfiles.get(id);
    if (active) return active;
    const opening = openingScripts.get(id);
    if (opening) return opening;
    const life = catalog.current(id);
    const pending = life.run(async () => {
      const session = await create(profile, catalog.scriptStorage(id), life.signal);
      if (life.signal.aborted) {
        session.shutdown();
        throw Error('Profile closed');
      }
      scriptProfiles.set(id, session);
      return session;
    });
    openingScripts.set(id, pending);
    try { return await pending; }
    finally { if (openingScripts.get(id) === pending) openingScripts.delete(id); }
  }
  const exceptions = new Map<string, Set<string>>();
  const exceptionsKey = '@host/filter-exceptions';
  // Each native command replaces a whole set. Keep the read, publication
  // and any rollback together, scoped to this incarnation of the profile.
  const siteChanges = new WeakMap<AbortSignal, Promise<void>>();
  function inSiteOrder<T>(profileId: string, operation: () => Promise<T>) {
    const life = catalog.current(profileId);
    const previous = siteChanges.get(life.signal);
    const work = life.run(async () => {
      await previous;
      life.signal.throwIfAborted();
      return operation();
    });
    siteChanges.set(life.signal, work.then(() => {}, () => {}));
    return work;
  }
  function store(profileId: string, name: string) {
    const data = stores.get(profileId);
    if (!data || typeof name !== 'string' || !name || name.startsWith('@host/') || name.length > 512) throw Error('Invalid profile key');
    return data;
  }
  // Only a newer shader decision can supersede an in-flight consent change.
  // Reader progress has its own ordering, even within the same profile.
  const readerWrites = new Map<string, Promise<void>>();
  const shaderWrites = new Map<string, Promise<void>>();
  const revoked = new Set<string>();
  function readerStorage(profileId: string, id: string) {
    if (!validId(id)) throw Error('Invalid download');
    const data = stores.get(profileId);
    function current() {
      if (!data || stores.get(profileId) !== data || removalPending.has(profileId)) throw Error('Profile closed');
      return data;
    }
    const key = (part: string) => {
      if (part !== 'position' && part !== 'position:direction') throw Error('Invalid reader preference');
      return '@host/reader/' + id + '/' + part;
    };
    async function write(name: string, value: string | null) {
      current();
      const entry = key(name);
      if (value && value.length > 512) throw Error('Reader preference too large');
      const pending = (readerWrites.get(profileId) ?? Promise.resolve()).then(async () => {
        if (value === null) await current().delete(entry);
        else await current().set(entry, value);
        current();
      });
      const complete = pending.catch(() => {});
      readerWrites.set(profileId, complete);
      try { await pending; }
      finally { if (complete === readerWrites.get(profileId)) readerWrites.delete(profileId); }
    }
    return {
      async get(name: string) {
        await readerWrites.get(profileId);
        const value = await current().get(key(name));
        current();
        return value;
      },
      set: (name: string, value: string) => write(name, value),
      delete: (name: string) => write(name, null),
    };
  }
  function shaderPreferences(profileId: string) {
    const data = stores.get(profileId);
    function current() {
      if (!data || stores.get(profileId) !== data || removalPending.has(profileId)) throw Error('Profile closed');
      return data;
    }
    return {
      async read() {
        await shaderWrites.get(profileId);
        const text = await current().get(shaderKey);
        current();
        return shaderSettings(text && !revoked.has(profileId) ? JSON.parse(text) : undefined);
      },
      async write(value: ViewportShaderSettings) {
        current();
        const unique = shaderSettings(value);
        if (!unique.preset) {
          revoked.add(profileId);
          for (const [id, view] of tabs) if (view.profileId === profileId) closeFrames(id);
        }
        const text = JSON.stringify(unique);
        if (text.length > 65536) throw Error('Shader settings too large');
        const pending = (shaderWrites.get(profileId) ?? Promise.resolve()).then(async () => {
          if (unique.allowSdr || unique.provider) await current().set(shaderKey, text);
          else await current().delete(shaderKey);
          current();
        });
        const complete = pending.catch(() => {});
        shaderWrites.set(profileId, complete);
        try {
          await pending;
          if (complete === shaderWrites.get(profileId)) revoked.delete(profileId);
        } finally {
          if (complete === shaderWrites.get(profileId)) shaderWrites.delete(profileId);
        }
      },
    };
  }
  const navigating = new Map<string, Promise<void>>();
  const closingTabs = new Map<string, Promise<void>>();
  function tab(tabId: string) {
    const owned = tabs.get(tabId);
    if (!owned || closingTabs.has(tabId)) throw Error('This viewport has closed');
    return owned;
  }
  let visible: string | undefined;
  let previous: string | undefined;
  function discardDocument(id: string) {
    const view = tab(id);
    // Replace the object synchronously so even a read which is already in
    // flight loses its authority before native navigation is acknowledged.
    tabs.set(id, { ...view, loading: true, video: undefined, matches: undefined,
      certificateWarning: warning(view), authenticated: policy?.authProbe ? 'unknown' : undefined });
    hits.delete(id);
    lastProbe.delete(id);
    challenges.delete(id);
    closeFrames(id);
  }
  function forgetTab(id: string) {
    hits.delete(id);
    lastProbe.delete(id);
    challenges.delete(id);
    tabs.delete(id);
    if (visible === id) { visible = undefined; previous = undefined; }
  }
  signal?.addEventListener('abort', () => {
    for (const id of tabs.keys()) {
      closeFrames(id);
      forgetTab(id);
    }
    for (const owner of scriptProfiles.values()) owner.shutdown();
    scriptProfiles.clear();
    openingScripts.clear();
  }, { once: true });
  function changePage<T>(id: string, operation: (profileId: string) => Promise<T>) {
    discardDocument(id);
    // Order only the native navigation commands. Neither page loads nor
    // polling may hold up Back, Stop or a new address.
    const before = navigating.get(id);
    const result = (async () => {
      if (before) await before;
      return operation(tab(id).profileId);
    })();
    const done = result.then(() => {}, () => {});
    navigating.set(id, done);
    return result.finally(() => { if (navigating.get(id) === done) navigating.delete(id); });
  }
  const removal = transport.dataRemoval && Object.freeze({
    kinds: Object.freeze([...transport.dataRemoval.kinds]), recent: Object.freeze([...transport.dataRemoval.recent]),
    bySite: Object.freeze([...transport.dataRemoval.bySite]), siteScope: transport.dataRemoval.siteScope,
  });
  function partition(id: string) {
    const profile = profiles.get(id);
    if (!profile) throw Error('Unknown profile');
    return { id, ephemeral: profile.ephemeral };
  }
  function profileRequest<T>(id: string, command: Record<string, unknown>) {
    const life = catalog.current(id);
    return life.run(() => transport.request<T>(command, life.signal));
  }
  // Only a host-rendered confirmation can consume an inspected file. Neither
  // its revision nor the profile lifetime ever crosses the worker port.
  const selections = new WeakSet<SelectedDownload>();
  async function inspectDownload(row: WorkspaceDownloadItem, operation: SelectedDownload['operation']): Promise<SelectedDownload> {
    const { id, profileId, fileName, receivedBytes } = row;
    if (!validId(id) || row.status !== 'completed' || !Number.isSafeInteger(receivedBytes) || receivedBytes < 0
      || !['play', 'read', 'delete'].includes(operation)) throw Error('Invalid download');
    const life = catalog.current(profileId);
    const { items } = await profileRequest<{ items: (WorkspaceDownloadFile & { revision: string })[] }>(profileId, {
      operation: 'downloadFiles', profileId, ids: [id],
    });
    life.signal.throwIfAborted();
    const file = items.find(item => item.id === id);
    if (!file || file.fileName !== fileName || file.receivedBytes !== receivedBytes ||
        typeof file.revision !== 'string' || !/^[a-f0-9]{64}$/.test(file.revision) ||
        (operation === 'play' && !file.playableInClient) || (operation === 'read' && !file.readableInClient)) {
      throw Error('Download changed');
    }
    const selection = Object.freeze({ profileId, id, fileName, receivedBytes, revision: file.revision, operation, signal: life.signal });
    selections.add(selection);
    return selection;
  }
  async function useDownload<T>(file: SelectedDownload, operation: SelectedDownload['operation'], run: () => Promise<T>) {
    const life = catalog.current(file.profileId);
    if (life.signal !== file.signal || operation !== file.operation || !selections.delete(file)) throw Error('Download changed');
    return life.run(run);
  }
  async function applyExceptions(profileId: string, hosts: Set<string>) {
    await profileRequest(profileId, { operation: 'setFilterExceptions', profileId, hosts: [...hosts] });
  }
  async function restoreExceptions(profileId: string) {
    if (exceptions.has(profileId)) return;
    const saved: unknown = JSON.parse(await stores.get(profileId)!.get(exceptionsKey) ?? '[]');
    if (!Array.isArray(saved) || !saved.every(host => typeof host === 'string' && new URL('https://' + host).hostname === host)) {
      throw Error('Invalid filter domains');
    }
    const hosts = new Set<string>(saved);
    if (hosts.size) await applyExceptions(profileId, hosts);
    catalog.current(profileId);
    exceptions.set(profileId, hosts);
  }
  const paused = (profileId: string, url: string) => exceptions.get(profileId)?.has(new URL(url).hostname) ?? false;
  const controller: HostWebEngine = {
    backend: 'system-webview',
    defaultContentMode: transport.defaultContentMode ?? 'desktop',
    userAgents: !policy && transport.nativeUserAgent ? browserAgents(transport.nativeUserAgent) : undefined,
    namedProfiles: !transport.privateWindow && transport.namedProfiles,
    privateProfiles: transport.privateProfiles === true,
    privateWindow: transport.privateWindow,
    dataRemoval: removal,
    downloadTargets: policy ? undefined : transport.downloadTargets,
    async setSitePermissions(profileId, rules) {
      if (!Array.isArray(rules)) throw Error('Invalid site permissions');
      const seen = new Set<string>();
      const permissions = rules.map(({ origin, popups, downloads }) => {
        if (typeof popups !== 'boolean' || typeof downloads !== 'boolean' || seen.has(origin)
          || new URL(destination(origin)).origin !== origin) throw Error('Invalid site permissions');
        seen.add(origin);
        return { origin, popups, downloads };
      });
      await inSiteOrder(profileId, async () => {
        await profileRequest(profileId, { operation: 'setSitePermissions', profile: partition(profileId), permissions });
        catalog.current(profileId);
        deniedDownloads.set(profileId, new Set(permissions.filter(item => !item.downloads).map(item => item.origin)));
      });
    },
    async listWebDataSites(profileId) {
      if (removal?.siteScope !== 'record') throw Error('Site records unavailable');
      const { items } = await profileRequest<{ items: string[] }>(profileId, { operation: 'webDataSites', profile: partition(profileId) });
      return [...new Set(items.filter(site => typeof site === 'string' && site.length > 0 && site.length <= 512 && acceptsRecord(site)))].sort();
    },
    async clearWebData(profileId, { kind, site, hours }) {
      if (!removal?.kinds.includes(kind)) throw Error('Unsupported data type');
      if (hours !== undefined && (![1, 24, 168, 672].includes(hours) || !removal.recent.includes(kind))) {
        throw Error('Unsupported time range');
      }
      if (site !== undefined) {
        if (typeof site !== 'string' || !site.trim() || site.length > 512 || site.includes('\0') || hours !== undefined
          || removal.siteScope === 'none' || !removal.bySite.includes(kind)) throw Error('Invalid site selection');
        if (removal.siteScope === 'record') {
          if (!acceptsRecord(site)) throw Error('Record outside the workspace sites');
        } else if (new URL(destination(site)).origin !== site) throw Error('Expected an HTTP origin');
      }
      await profileRequest(profileId, { operation: 'clearWebData', profile: partition(profileId), kind, site, hours });
    },
    listProfiles: catalog.list,
    ensureProfile: catalog.ensure,
    async deleteProfile(profileId) {
      await catalog.remove(profileId, () => {
        for (const [id, view] of tabs) if (view.profileId === profileId) {
          closeFrames(id);
          forgetTab(id);
        }
        scriptProfiles.get(profileId)?.shutdown();
        scriptProfiles.delete(profileId);
        openingScripts.delete(profileId);
        exceptions.delete(profileId);
        approved.delete(profileId);
        revoked.delete(profileId);
        deniedDownloads.delete(profileId);
        readerWrites.delete(profileId);
        shaderWrites.delete(profileId);
      });
    },
    async getProfileValue(profileId, name) { return store(profileId, name).get(name); },
    async setProfileValue(profileId, name, value) {
      if (value !== null && typeof value !== 'string') throw Error('Invalid profile value');
      const data = store(profileId, name);
      if (value === null) await data.delete(name);
      else await data.set(name, value);
    },
    async listDownloads(profileId) {
      if (!profiles.has(profileId)) throw Error('Unknown profile');
      return profileRequest<WorkspaceDownloadItem[]>(profileId, { operation: 'downloads', profileId });
    },
    async forgetDownload(profileId, id) {
      if (!profiles.has(profileId) || !validId(id)) throw Error('Unknown download');
      await profileRequest(profileId, { operation: 'forgetDownload', profileId, id });
    },
    async setFilterRules(text) {
      signal?.throwIfAborted();
      if (typeof text !== 'string' || text.length > 24 * 1024 * 1024 || text.includes('\0')) throw Error('Invalid filter list');
      const { ruleCount } = await transport.request<{ ruleCount: number }>({ operation: 'setFilterRules', text }, signal);
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(ruleCount) || ruleCount < 0 || (ruleCount === 0) !== (text === '')) throw Error('Filter update failed');
      return { ruleCount };
    },
    async setDomainShields(tabId, shields) {
      const view = tab(tabId);
      const { profileId } = view;
      const hostname = new URL(view.url).hostname;
      if (typeof shields.scriptsPaused === 'boolean' && shields.adblockPaused === undefined) {
        const owner = await scripts(profileId);
        await owner.pause(hostname, shields.scriptsPaused);
        for (const [id, open] of tabs) if (open.profileId === profileId) {
          tabs.set(id, { ...open, scriptsPaused: owner.paused(open.url) });
        }
        return { ...tab(tabId) };
      }
      const { adblockPaused } = shields;
      if (typeof adblockPaused !== 'boolean' || shields.scriptsPaused !== undefined) throw Error('Unsupported shield');
      return inSiteOrder(profileId, async () => {
        if (new URL(tab(tabId).url).hostname !== hostname) throw Error('Page changed');
        const previous = exceptions.get(profileId)!;
        const data = stores.get(profileId)!;
        const hosts = new Set(previous);
        if (adblockPaused) hosts.add(hostname);
        else hosts.delete(hostname);
        await applyExceptions(profileId, hosts);
        try { await data.set(exceptionsKey, JSON.stringify([...hosts])); }
        catch (reason) {
          if (stores.get(profileId) === data) await applyExceptions(profileId, previous);
          throw reason;
        }
        if (stores.get(profileId) !== data) throw Error('Profile closed');
        // The initiating tab may have closed while its durable change was
        // committing. Publish the result to all other tabs before replying.
        exceptions.set(profileId, hosts);
        for (const [id, open] of tabs) if (open.profileId === profileId) {
          tabs.set(id, { ...open, adblockPaused: paused(profileId, open.url) });
        }
        return { ...tab(tabId) };
      });
    },
    async openTab({ profileId = 'default', url, contentMode = 'auto', originalPage = false, userAgent, hardwareAcceleration }, languages) {
      if (hardwareAcceleration !== undefined && (policy || typeof hardwareAcceleration !== 'boolean')) throw Error('Invalid acceleration policy');
      if (userAgent !== undefined && (policy || !validAgent(userAgent))) throw Error('Invalid browser User-Agent');
      if (!['auto', 'desktop', 'mobile', 'hybrid-watch'].includes(contentMode) ||
          (!policy && (contentMode === 'hybrid-watch' || originalPage)) || typeof originalPage !== 'boolean') {
        throw Error('Unsupported viewport layout');
      }
      const mode = contentMode === 'auto' ? controller.defaultContentMode ?? 'desktop' : contentMode;
      return startViewport(profileId, async check => {
        check();
        const profile = profiles.get(profileId);
        if (!profile) throw Error('Unknown profile');
        await inSiteOrder(profileId, () => restoreExceptions(profileId));
        check();
        const tabId = crypto.randomUUID().replaceAll('-', '');
        const view: WebEngineTabViewport = { tabId, profileId, contentMode: mode,
          authenticated: policy?.authProbe ? 'unknown' : undefined, url: destination(url), title: '', loading: true,
          canGoBack: false, canGoForward: false, adblockPaused: paused(profileId, url), scriptsPaused: false };
        const owner = transport.documentScripts && await scripts(profileId);
        check();
        view.scriptsPaused = owner?.paused(view.url) ?? false;
        if (owner) Object.assign(view, owner.matchingScripts(view.url));
        const program = owner?.prepare(tabId);
        await transport.request({ operation: 'open', tabId, profile: { id: profileId, ephemeral: profile.ephemeral },
          url: view.url, siteHosts: policy?.hosts, contentMode: mode, authProbe: policy?.authProbe,
          userAgent: userAgent ?? controller.userAgents?.[mode === 'mobile' ? 'mobile' : 'desktop'],
          hardwareAcceleration,
          acceptLanguage: languages && languageHeader(languages),
          initialization: [languages && transport.documentScripts && languageScript(languages), !policy && transport.performance?.initialization,
            transport.frames?.initialization,
            program?.initialization, originalPage ? undefined : policy?.program?.(mode) ?? policy?.initialization].filter(Boolean).join('\n') || undefined }, signal);
        try { check(); program?.start(); }
        catch (reason) { await transport.request({ operation: 'close', tabId }); throw reason; }
        view.adblockPaused = paused(profileId, view.url);
        tabs.set(tabId, view);
        return { ...view };
      });
    },
    async navigateTab(tabId, url) {
      const address = destination(url);
      return changePage(tabId, async profileId => {
        await profileRequest(profileId, { operation: 'navigate', tabId, url: address });
        const view = { ...tab(tabId), url: address, title: '', loading: true, video: undefined };
        const owner = scriptProfiles.get(profileId);
        view.adblockPaused = paused(profileId, address);
        view.scriptsPaused = owner?.paused(address) ?? false;
        Object.assign(view, owner?.matchingScripts(address));
        view.certificateWarning = warning(view);
        tabs.set(tabId, view);
        return { ...view };
      });
    },
    async readTab(tabId) {
      const old = tab(tabId);
      if (navigating.has(tabId)) return { view: { ...old }, popups: [] };
      const { popups, contextMenu, nativeFullscreen, scriptLink, certificate, ...state } = await transport.request<{
        certificate?: CertificateChallenge | null;
        scriptLink?: string;
        nativeFullscreen?: boolean;
        popups: string[]; contextMenu?: { link?: string; media?: string };
      } &
        Pick<WebEngineTabViewport, 'matches' | 'url' | 'title' | 'loading' | 'canGoBack' | 'canGoForward' | 'crashed'>>({ operation: 'read', tabId });
      // Discard an obsolete read before it can touch script channels, close a
      // replacement video, or cache a login probe against the wrong document.
      if (tabs.get(tabId) !== old) return { view: { ...tab(tabId) }, popups: [] };
      // Disconnected controllers may return their initial URL, a blank document
      // or stale popups. Restore only the last trusted top-level navigation.
      const view = state.crashed
        ? { ...old, matches: undefined, crashed: true, loading: false, canGoBack: false, canGoForward: false }
        : { ...old, ...state, matches: state.matches ?? undefined, url: destination(state.url), tabId, profileId: old.profileId };
      transport.onFullscreen?.(tabId, !state.crashed ? nativeFullscreen : false);
      view.adblockPaused = paused(view.profileId, view.url);
      const owner = scriptProfiles.get(view.profileId);
      view.scriptsPaused = owner?.paused(view.url) ?? false;
      if (policy?.authProbe) {
        if (state.crashed || state.loading) {
          view.authenticated = 'unknown';
          lastProbe.delete(tabId);
        } else if (old.url !== view.url || Date.now() >= (lastProbe.get(tabId) ?? 0)) {
          const result = await transport.request<{ authenticated?: unknown }>({ operation: 'authentication', tabId }).catch(() => undefined);
          if (tabs.get(tabId) !== old) return { view: { ...tab(tabId) }, popups: [] };
          view.authenticated = typeof result?.authenticated === 'boolean' ? result.authenticated : 'unknown';
          lastProbe.set(tabId, Date.now() + 3000);
        } else view.authenticated = old.authenticated;
      }
      Object.assign(view, owner?.matchingScripts(view.url));
      if (state.crashed || state.loading || !owner) view.activeScriptCount = 0;
      if (state.crashed) owner?.close(tabId);
      if (transport.frames) {
        if (state.crashed || state.loading) {
          closeFrames(tabId);
          view.video = undefined;
        } else view.video = await transport.frames.inspect(tabId);
      }
      if (tabs.get(tabId) !== old) {
        if (!tabs.has(tabId)) lastProbe.delete(tabId);
        return { view: { ...tab(tabId) }, popups: [] };
      }
      if (certificate && !state.crashed) challenges.set(tabId, certificate);
      else challenges.delete(tabId);
      view.certificateWarning = challenges.has(tabId) || warning(view);
      tabs.set(tabId, view);
      const hit = !state.crashed && !state.loading && contextMenu ? {
        link: hitAddress(contextMenu.link), media: hitAddress(contextMenu.media),
      } : undefined;
      if (state.crashed || state.loading || hits.get(tabId)?.page !== view.url) hits.delete(tabId);
      if (hit) hits.set(tabId, { page: view.url, urls: new Set([hit.link, hit.media].filter((url): url is string => !!url)) });
      return { view: { ...view }, popups: state.crashed ? [] : popups.map(hitAddress)
        .filter((url): url is string => !!url && (!policy || policy.accepts(url))),
        scriptLink: !policy && owner && !state.crashed ? hitAddress(scriptLink) : undefined, contextMenu: hit };
    },
    async controlTab(tabId, command, text = '', backwards = false) {
      tab(tabId);
      if (!['back', 'forward', 'reload', 'stop', 'find', 'clearMatches'].includes(command) || typeof text !== 'string' || typeof backwards !== 'boolean') {
        throw Error('Unsupported viewport operation');
      }
      if (text.length > 4096 || command === 'find' && !text) {
        throw Error('Invalid find query');
      }
      const action = { operation: command, tabId, text, backwards };
      if (command === 'find' || command === 'clearMatches') await transport.request(action);
      else await changePage(tabId, async profileId => {
        await profileRequest(profileId, action);
        tab(tabId);
      });
    },
    async closeTab(tabId) {
      const pending = closingTabs.get(tabId);
      if (pending) return pending;
      const { profileId } = tab(tabId);
      scriptProfiles.get(profileId)?.close(tabId);
      discardDocument(tabId);
      const closing = profileRequest<void>(profileId, { operation: 'close', tabId }).then(() => forgetTab(tabId));
      closingTabs.set(tabId, closing);
      try { await closing; }
      finally { closingTabs.delete(tabId); }
    },
    async hibernateInactiveProfiles(activeProfileId) {
      if (!profiles.has(activeProfileId)) throw Error('Unknown profile');
      const change = { active: activeProfileId };
      hibernating.add(change);
      for (const operation of starting) if (operation.profileId !== activeProfileId) operation.retired = true;
      try { await profileRequest(activeProfileId, { operation: 'hibernate', profileId: activeProfileId }); }
      finally { hibernating.delete(change); }
      for (const [id, owner] of scriptProfiles) if (id !== activeProfileId) owner.shutdown();
      for (const [id, view] of tabs) if (view.profileId !== activeProfileId) {
        closeFrames(id);
        forgetTab(id);
      }
    },
  };
  if (transport.webExtensions && !policy && !transport.privateWindow) {
    controller.webExtensions = async (profileId, command) => {
      const profile = partition(profileId);
      if (profile.ephemeral) throw Error('Extensions are not available in private profiles');
      const kind = command?.kind;
      if (!['list', 'install', 'enable', 'disable', 'remove', 'perform'].includes(kind)) throw Error('Invalid extension operation');
      const id = 'id' in command ? command.id : undefined;
      if (kind !== 'list' && kind !== 'install' && (!id || !validId(id))) throw Error('Invalid extension identifier');
      const tabId = kind === 'perform' ? command.tabId : undefined;
      if (kind === 'perform' && (!tabId || tab(tabId).profileId !== profileId || tab(tabId).crashed)) throw Error('Unavailable extension tab');
      const result = await profileRequest<{ items: import('@mediamanager/plugin-sdk').WebExtensionItem[] }>(profileId, {
        operation: 'extensions', profile, kind, id, tabId,
      });
      return result.items;
    };
  }
  if (transport.downloadTargets) {
    controller.downloadFiles = async (profileId, ids) => {
      if (!profiles.has(profileId) || !Array.isArray(ids) || ids.length > 128 || ids.some(id => !validId(id))) {
        throw Error('Invalid download selection');
      }
      const result = await profileRequest<{ items: WorkspaceDownloadFile[] }>(profileId, { operation: 'downloadFiles', profileId, ids });
      // File revisions are for host-confirmed actions only.
      return result.items.filter(item => ids.includes(item.id)).map(({ id, fileName, receivedBytes, playableInClient, readableInClient }) =>
        ({ id, fileName, receivedBytes, playableInClient, ...(readableInClient !== undefined && { readableInClient }) }));
    };
  }
  if (!policy && transport.performance) {
    const performance = transport.performance;
    controller.canSleepTab = async (id, url) => {
      const current = tab(id);
      if (current.url !== url || current.crashed || current.certificateWarning || challenges.has(id) || current.video) return false;
      return performance.idle(id, url);
    };
    controller.browserPerformance = async ({ activeTab, energy, preload }) => {
      signal?.throwIfAborted();
      const view = activeTab ? tab(activeTab) : undefined;
      const disabled = !view || view.loading || view.crashed || profiles.get(view.profileId)?.ephemeral || !view.url.startsWith('https:');
      return performance.status({ activeTab, energy, preload: disabled ? 'off' : preload });
    };
  }
  if (transport.frames) {
    const frames = transport.frames;
    controller.setFrameCaptureTarget = async (id, target) => {
      const view = tab(id);
      frameRequests.get(id)?.abort();
      const request = new AbortController();
      frameRequests.set(id, request);
      const mediaKey = view.video?.mediaKey;
      const check = () => {
        request.signal.throwIfAborted();
        const latest = tab(id);
        if (latest.loading || latest.crashed || latest.url !== view.url || mediaKey && latest.video?.mediaKey !== mediaKey)
          throw Error('Viewport changed');
      };
      try {
        if (target !== 'none') {
          if (view.loading || view.crashed) throw Error('Viewport unavailable');
          const settings = await shaderPreferences(view.profileId).read();
          check();
          if (!settings.preset || revoked.has(view.profileId)) throw Error('Frame processing requires a selected preset and user consent');
        }
        const result = await frames.select(id, target, { signal: request.signal, mediaKey });
        request.signal.throwIfAborted();
        if (result.active) {
          try {
            check();
            if (revoked.has(view.profileId) || removalPending.has(view.profileId)) throw Error('Viewport unavailable');
          } catch (reason) { closeFrames(id); throw reason; }
        }
        return result;
      } finally { if (frameRequests.get(id) === request) frameRequests.delete(id); }
    };
  }
  if (transport.documentScripts) {
    controller.listUserscripts = async id => (await scripts(id)).list();
    controller.registerUserscript = async (id, program) => (await scripts(id)).register(program);
    controller.setUserscriptEnabled = async (id, key, enabled) => (await scripts(id)).enable(key, enabled);
    controller.removeUserscript = async (id, key) => (await scripts(id)).remove(key);
  }
  return {
    controller: Object.freeze(controller),
    // The native challenge stays outside the plugin API. A page, script or
    // provider can neither construct the warning nor approve its own request.
    certificate: (tabId: string) => challenges.get(tabId),
    async decideCertificate(tabId: string, id: string, allow: boolean) {
      const current = challenges.get(tabId), view = tab(tabId);
      if (!current || current.id !== id) throw Error('Certificate request expired');
      challenges.delete(tabId);
      await profileRequest(view.profileId, { operation: 'certificateDecision', tabId, id, allow });
      if (allow && tabs.has(tabId) && profiles.has(view.profileId)) {
        const hosts = approved.get(view.profileId) ?? new Set<string>();
        hosts.add(new URL('https://' + current.host).hostname);
        approved.set(view.profileId, hosts);
      }
    },
    // Keep source downloads on the host side of the worker boundary. Only the
    // visible import form can initiate the fetch, never a provider RPC.
    importUserscript: !policy && transport.documentScripts ? async (profileId: string, url: string, signal: AbortSignal) =>
      (await scripts(profileId)).importFromUrl(url, signal) : undefined,
    // Keep callbacks in the host. A workspace worker cannot invoke or persist
    // a command, or substitute a different label for the script's command.
    scriptCommands: !policy && transport.documentScripts ? (profileId: string, tabId: string) => {
      const current = () => {
        const view = tabs.get(tabId);
        if (!view || view.profileId !== profileId || view.loading || view.crashed || view.scriptsPaused ||
            !/^https?:\/\//i.test(view.url)) return [];
        return scriptProfiles.get(profileId)?.commands(tabId, view.url) ?? [];
      };
      return current().map(({ name, label, token }) => ({
        name, label, token, run: () => current().find(item => item.token === token)?.run() ?? false,
      }));
    } : undefined,
    shaderPreferences,
    playbackProfile: catalog.playbackProfile,
    readerStorage,
    inspectDownload,
    useDownload,
    async openDownloadFolder(profileId: string, id: string) {
      if (!validId(id)) throw Error('Invalid download');
      await profileRequest<void>(profileId, { operation: 'openDownloadFolder', profileId, id });
    },
    async downloadTarget(tabId: string, url: string) {
      const current = tab(tabId), hit = hits.get(tabId), address = target(url);
      if (!controller.downloadTargets || visible !== tabId || current.crashed || current.loading ||
          !hit?.urls.has(address) || current.url !== hit.page) throw Error('The selected item has changed');
      await inSiteOrder(current.profileId, async () => {
        const view = tab(tabId);
        if (visible !== tabId || view.crashed || view.loading || hits.get(tabId) !== hit || view.url !== hit.page) {
          throw Error('The selected item has changed');
        }
        const permissions = deniedDownloads.get(current.profileId);
        const origin = new URL(address).origin, page = new URL(hit.page).origin;
        if (permissions?.has(page) || permissions?.has(origin) || controller.downloadTargets === 'same-origin' && page !== origin) {
          throw Error('Download unavailable for this site');
        }
        await profileRequest(current.profileId, { operation: 'downloadTarget', tabId, url: address, page: hit.page });
        if (hits.get(tabId) === hit) hits.delete(tabId);
      });
    },
    ownsTab: (tabId: string, profileId: string) => tabs.get(tabId)?.profileId === profileId,
    ownsProfile: (id: string) => profiles.has(id),
    async present(tabId?: string, bounds?: ViewportBounds, occluded = !tabId) {
      signal?.throwIfAborted();
      if (tabId) {
        tab(tabId);
        if (!bounds && !occluded) throw Error('Missing viewport bounds');
      }
      if (visible && visible !== tabId) closeFrames(visible);
      const next = JSON.stringify([bounds, occluded]);
      if (visible === tabId && next === previous) return;
      await transport.request({ operation: 'present', tabId, bounds, occluded, pauseMedia: !tabId }, signal);
      signal?.throwIfAborted();
      visible = tabId;
      previous = next;
    },
  };
}
