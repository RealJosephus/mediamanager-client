import type { NativeTransferCommand } from './native-downloads.ts';
import { requestBody } from './request-body.ts';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { ProviderIds, SourceFetch } from '@mediamanager/plugin-sdk';
import type { CatalogDomain, CatalogIdentity, ConnectionRenewal, LibraryPersistence, PreferenceName, WatchProgressRecord } from '@mediamanager/sqlite-engine';

type Scope = { pluginId: string; slotId: string };
type StorageScope = Scope & { requireConnection: boolean; loginRevision?: number };
type WatchProgressKey = Pick<WatchProgressRecord, 'slotId' | 'itemId' | 'mediaSourceId'>;
export type StorageCommand =
  | { operation: 'rememberCatalog'; slotId: string; domain: CatalogDomain; entries: readonly CatalogIdentity[]; cachedAt: number; ttlMs: number }
  | { operation: 'findCatalog'; domain: CatalogDomain; ids: ProviderIds; now: number; scopes?: Readonly<Record<string, string | null>> }
  | { operation: 'readPreference'; name: PreferenceName }
  | { operation: 'writePreference'; name: PreferenceName; value: string | null }
  | { operation: 'readQualityDefaults' }
  | { operation: 'writeQualityDefaults'; value: string }
  | { operation: 'readMusicQueue' }
  | { operation: 'writeMusicQueue'; value: string }
  | { operation: 'listSlots'; enabledOnly?: boolean }
  | { operation: 'activeSlot' | 'pluginEnabledStates' | 'listUnsyncedWatchProgress' | 'watchSyncDestinations' }
  | { operation: 'pluginGrantStates'; pluginIds: readonly string[] }
  | { operation: 'upsertSlot'; slot: ConnectionSlot }
  | { operation: 'setConnectionName'; slotId: string; name: string; original?: string }
  | ({ operation: 'confirmConnection'; capabilities?: ConnectionSlot['capabilities']; renewal?: ConnectionRenewal }
    & Pick<ConnectionSlot, 'slotId' | 'loginRevision' | 'pluginId' | 'serverId' | 'userId' | 'username' | 'deviceId' | 'address' | 'playable' | 'isApiKeyAdmin'>)
  | { operation: 'deleteSlot' | 'setActiveSlot'; slotId: string }
  | { operation: 'swapPriorities'; first: string; second: string }
  | { operation: 'setPluginEnabled'; pluginId: string; enabled: boolean; onlyIfUnset?: boolean }
  | { operation: 'resetPluginPreference'; pluginId: string }
  | { operation: 'upsertWatchProgress'; progress: Omit<WatchProgressRecord, 'revision'> }
  | { operation: 'nextWatchRevision' }
  | ({ operation: 'getWatchProgress' } & WatchProgressKey)
  | ({ operation: 'markWatchProgressSynced'; revision: number } & WatchProgressKey)
  | { operation: 'applyPlayedChange'; slotId: string; loginRevision: number; itemId: string; played: boolean; requestedAt: number; revision: number }
  | { operation: 'enqueueWatchEvent'; targetSlotId: string; originSlotId: string; eventId: string; updatedAt: number; payload: string }
  | { operation: 'pendingWatchEvents'; targetSlotId: string; originSlotIds?: readonly string[] }
  | { operation: 'acknowledgeWatchEvents'; targetSlotId: string; eventIds: readonly string[] }
  | { operation: 'setWatchSyncDestination'; originSlotId: string; targetSlotId: string | null }
  | ({ operation: 'linkPlaybackPlugin' | 'clearScope' } & Scope)
  | ({ operation: 'listKeys' } & StorageScope)
  | ({ operation: 'get' | 'delete'; key: string } & StorageScope)
  | ({ operation: 'set'; key: string; value: string; updatedAt: number } & StorageScope);

interface HttpRequest {
  pluginId: string;
  sessionCookies?: Readonly<Record<string, string>>;
  base: string;
  url: string;
  method: string;
  headers: [string, string][];
  body?: string;
  binary?: string;
  follow: boolean;
  timeoutMs?: number;
}
interface HttpReply {
  status: number;
  headers: [string, string][];
  body: string | null;
  binary?: string;
  redirected: boolean;
}
interface ExtractRequest { pluginId: string; base: string; url: string }
type Network = import('@mediamanager/app-state/quality-preferences').QualityNetwork;
type HostCommand = StorageCommand | { operation: 'transfer'; request: NativeTransferCommand } | { operation: 'qualityNetwork' } | { operation: 'fetch'; request: HttpRequest }
  | { operation: 'cancelFetch'; id: number }
  | { operation: 'extractors' } | { operation: 'extract'; request: ExtractRequest } | { operation: 'cancelExtract'; id: number };
type HostRequest = { id: number; command: HostCommand };
type HostReply = { id: number } & ({ value: unknown } | { error: string });
export interface LibraryHost {
  /** A profile-bound host cannot outlive its viewport or browser partition. */
  lifetime?: AbortSignal;
  transfer?(request: NativeTransferCommand): Promise<unknown>;
  qualityNetwork?(): Promise<Network | undefined>;
  storage(command: StorageCommand): Promise<unknown>;
  fetch(request: HttpRequest, signal: AbortSignal): Promise<HttpReply>;
  extractors?(): Promise<string[]>;
  extract?(request: ExtractRequest, signal: AbortSignal): Promise<Record<string, unknown>>;
}

export function hostPluginStorage(send: LibraryHost['storage']):
  Pick<LibraryPersistence, 'scopedPluginStorage' | 'linkPlaybackPlugin' | 'listPluginEnabledStates' | 'setPluginEnabled' | 'resetPluginPreference'> {
  return {
    listPluginEnabledStates: async () => new Map(await send({ operation: 'pluginEnabledStates' }) as [string, boolean][]),
    async setPluginEnabled(pluginId, enabled, onlyIfUnset) { await send({ operation: 'setPluginEnabled', pluginId, enabled, onlyIfUnset }); },
    async resetPluginPreference(pluginId) { await send({ operation: 'resetPluginPreference', pluginId }); },
    linkPlaybackPlugin: async (pluginId, slotId) =>
      await send({ operation: 'linkPlaybackPlugin', pluginId, slotId }) === true,
    scopedPluginStorage(pluginId, slotId, requireConnection = false, loginRevision) {
      const scope = { pluginId, slotId, requireConnection, ...loginRevision !== undefined && { loginRevision } };
      return {
        get: key => send({ operation: 'get', ...scope, key }) as Promise<string | null>,
        async set(key, value) { await send({ operation: 'set', ...scope, key, value, updatedAt: Date.now() }); },
        async delete(key) { await send({ operation: 'delete', ...scope, key }); },
        listKeys: () => send({ operation: 'listKeys', ...scope }) as Promise<string[]>,
      };
    },
  };
}

export function attachLibraryHost(port: MessagePort, host: LibraryHost) {
  let closed = false;
  const extracting = new Map<number, AbortController>();
  const fetching = new Map<number, AbortController>();
  async function handle({ id, command }: HostRequest) {
    switch (command.operation) {
      case 'transfer': return host.transfer?.(command.request);
      case 'qualityNetwork': return host.qualityNetwork?.();
      case 'cancelFetch': fetching.get(command.id)?.abort(); return;
      case 'fetch': {
        if (fetching.has(id)) throw Error('forbidden');
        const controller = new AbortController();
        fetching.set(id, controller);
        try { return await host.fetch(command.request, controller.signal); }
        finally { fetching.delete(id); }
      }
      case 'extractors': return host.extractors?.() ?? [];
      case 'cancelExtract': extracting.get(command.id)?.abort(); return;
      case 'extract': {
        if (!host.extract || extracting.has(id)) throw Error('forbidden');
        const controller = new AbortController();
        extracting.set(id, controller);
        try { return await host.extract(command.request, controller.signal); }
        finally { extracting.delete(id); }
      }
      default: return host.storage(command);
    }
  }
  port.onmessage = ({ data }: MessageEvent<HostRequest>) => {
    const operation = handle(data);
    void operation.then(
      value => { if (!closed) port.postMessage({ id: data.id, value } satisfies HostReply); },
      error => {
        if (!closed) port.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) } satisfies HostReply);
      },
    );
  };
  return () => {
    closed = true;
    for (const controller of fetching.values()) controller.abort();
    fetching.clear();
    for (const controller of extracting.values()) controller.abort();
    extracting.clear();
    port.close();
  };
}

function encodeBinary(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length > 1024 * 1024) throw Error('size');
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

export function libraryServicesFromPort(port: MessagePort) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let serial = 0;
  port.onmessage = ({ data }: MessageEvent<HostReply>) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if ('error' in data) request.reject(new Error(data.error));
    else request.resolve(data.value);
  };
  port.onmessageerror = () => {
    for (const request of pending.values()) request.reject(new Error('Library host bridge failed.'));
    pending.clear();
  };
  function call<T>(command: HostCommand, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = ++serial;
      function abort() {
        pending.delete(id);
        if (command.operation === 'fetch') void call({ operation: 'cancelFetch', id }).catch(() => {});
        if (command.operation === 'extract') void call({ operation: 'cancelExtract', id }).catch(() => {});
        reject(signal?.reason);
      }
      signal?.addEventListener('abort', abort, { once: true });
      pending.set(id, {
        resolve: value => { signal?.removeEventListener('abort', abort); resolve(value as T); },
        reject: reason => { signal?.removeEventListener('abort', abort); reject(reason); },
      });
      port.postMessage({ id, command } satisfies HostRequest);
    });
  }
  const store: LibraryPersistence = {
    rememberCatalog: (slotId, domain, entries, cachedAt, ttlMs) => call({ operation: 'rememberCatalog', slotId, domain, entries, cachedAt, ttlMs }),
    findCatalog: (domain, ids, now, scopes) => call({ operation: 'findCatalog', domain, ids, now, scopes }),
    readPreference: name => call({ operation: 'readPreference', name }),
    writePreference: (name, value) => call({ operation: 'writePreference', name, value }),
    readQualityDefaults: () => call({ operation: 'readQualityDefaults' }),
    writeQualityDefaults: value => call({ operation: 'writeQualityDefaults', value }),
    readMusicQueue: () => call({ operation: 'readMusicQueue' }),
    writeMusicQueue: value => call({ operation: 'writeMusicQueue', value }),
    listConnectionSlots: scope => call({ operation: 'listSlots', enabledOnly: scope === 'enabled' }),
    async upsertConnectionSlot(slot) {
      if (!await call<boolean>({ operation: 'upsertSlot', slot })) throw Error('forbidden');
    },
    setConnectionName: (slotId, name, original) => call({ operation: 'setConnectionName', slotId, name, original }),
    confirmConnection: (slot, refresh) => {
      const { slotId, pluginId, serverId, userId, deviceId, address, playable, isApiKeyAdmin } = slot;
      return call<boolean>({ operation: 'confirmConnection', slotId, pluginId, serverId, userId, deviceId, address, playable,
        isApiKeyAdmin, loginRevision: slot.loginRevision, renewal: typeof refresh === 'object' ? refresh : undefined,
        username: refresh === true ? slot.username : undefined, capabilities: refresh === true ? slot.capabilities : undefined });
    },
    deleteConnectionSlot: slotId => call({ operation: 'deleteSlot', slotId }),
    swapConnectionPriorities: (first, second) => call({ operation: 'swapPriorities', first, second }),
    activeSlot: async () => (await call<string | null>({ operation: 'activeSlot' })) ?? undefined,
    setActiveSlot: slotId => call({ operation: 'setActiveSlot', slotId }),
    upsertWatchProgress: progress => call({ operation: 'upsertWatchProgress', progress: { ...progress, updatedAt: progress.updatedAt ?? Date.now() } }),
    getWatchProgress: (slotId, itemId, mediaSourceId) => call({ operation: 'getWatchProgress', slotId, itemId, mediaSourceId }),
    listUnsyncedWatchProgress: () => call({ operation: 'listUnsyncedWatchProgress' }),
    nextWatchRevision: () => call({ operation: 'nextWatchRevision' }),
    markWatchProgressSynced: (slotId, itemId, mediaSourceId, revision) =>
      call({ operation: 'markWatchProgressSynced', slotId, itemId, mediaSourceId, revision }),
    applyPlayedChange: (slotId, loginRevision, itemId, played, requestedAt, revision) =>
      call({ operation: 'applyPlayedChange', slotId, loginRevision, itemId, played, requestedAt, revision }),
    enqueueWatchEvent: (targetSlotId, originSlotId, event) => call({ operation: 'enqueueWatchEvent', targetSlotId, originSlotId,
      eventId: event.eventId, updatedAt: event.updatedAt, payload: JSON.stringify(event) }),
    pendingWatchEvents: (targetSlotId, originSlotIds) => call({ operation: 'pendingWatchEvents', targetSlotId, originSlotIds }),
    acknowledgeWatchEvents: (targetSlotId, eventIds) => call({ operation: 'acknowledgeWatchEvents', targetSlotId, eventIds }),
    watchSyncDestinations: () => call({ operation: 'watchSyncDestinations' }),
    setWatchSyncDestination: (originSlotId, targetSlotId) => call({ operation: 'setWatchSyncDestination', originSlotId, targetSlotId }),
    ...hostPluginStorage(call),
    clearPluginStorage: (pluginId, slotId) => call({ operation: 'clearScope', pluginId, slotId }),
  };
  function fetchSource(base: string, pluginId: string): SourceFetch {
    return async (input, init) => {
      const request = new Request(input, init);
      const payload = await requestBody(request, init);
      const body = typeof payload === 'string' ? payload : undefined;
      const binary = payload instanceof ArrayBuffer ? encodeBinary(payload) : undefined;
      const reply = await call<HttpReply>({ operation: 'fetch', request: {
        pluginId, base, url: request.url, method: request.method, headers: Array.from(request.headers.entries()),
        body, binary, follow: request.redirect === 'follow', sessionCookies: init?.sessionCookies,
        timeoutMs: init?.timeoutMs,
      } }, request.signal);
      const empty = request.method === 'HEAD' || [204, 205, 304].includes(reply.status);
      const data = reply.binary === undefined ? reply.body : Uint8Array.from(atob(reply.binary), c => c.charCodeAt(0));
      const response = new Response(empty ? null : data, { status: reply.status, headers: reply.headers });
      Object.defineProperties(response, { url: { value: request.url }, redirected: { value: reply.redirected } });
      return response;
    };
  }
  return { store, fetchSource,
    transfer: <T>(request: NativeTransferCommand) => call<T>({ operation: 'transfer', request }),
    qualityNetwork: () => call<Network | undefined>({ operation: 'qualityNetwork' }),
    extractors: () => call<string[]>({ operation: 'extractors' }),
    extract: (request: ExtractRequest, signal: AbortSignal) =>
      call<Record<string, unknown>>({ operation: 'extract', request }, signal),
  };
}
