import { createLibraryHub } from '@mediamanager/app-state/library';
import { systemLocale } from '@mediamanager/i18n';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { playbackPluginStorage, type SqlExecutor, type SqlRow } from '@mediamanager/sqlite-engine';
import { DeviceMediaStore, deviceDownloads } from '@mediamanager/app-state/device-downloads';
import { televisionFiles } from './offline-files.ts';
import { schema, sources } from '@mediamanager/tv-library-bundle';
import { openAsync } from '@op-engineering/op-sqlite';
import { requireOptionalNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import { Paths } from 'expo-file-system';
import { tvPluginHost } from './plugin-native';
import { tvSources } from './source-runtime';
import { Platform } from 'react-native';
import 'react-native-url-polyfill/auto';
import { version } from './package.json';

export const createLibraryDeviceId = () => randomUUID().replaceAll('-', '');

async function initializeStore() {
  const location = Platform.OS === 'ios' ? decodeURIComponent(new URL(Paths.cache.uri).pathname) : undefined;
  const connection = await openAsync({ name: 'mediamanager-library.sqlite3', ...(location ? { location } : {}) });
  try {
    await connection.execute('PRAGMA foreign_keys = ON');
    await connection.execute('PRAGMA busy_timeout = 5000');
    await connection.execute('PRAGMA journal_mode = WAL');
    await connection.executeBatch(schema.map(sql => [sql]));
    const db: Pick<SqlExecutor, 'query' | 'run'> = {
      async query(sql, values = []) { return (await connection.execute(sql, [...values])).rows as SqlRow[]; },
      async run(sql, values = []) { await connection.execute(sql, [...values]); },
    };
    const store = new DeviceMediaStore(db, televisionFiles, createLibraryDeviceId);
    await store.downloads.cleanDisconnectedSlots();
    return store;
  } catch (error) {
    await connection.closeAsync();
    throw error;
  }
}

let store: ReturnType<typeof initializeStore> | undefined;
export function openLibraryStore() {
  store ??= initializeStore().catch(error => { store = undefined; throw error; });
  return store;
}

export function effectStorage(pluginId: string, scope: string): ScopedStorage {
  let handle: Promise<ScopedStorage> | undefined;
  const storage = () => handle ??= openLibraryStore().then(store => playbackPluginStorage(store, pluginId, scope));
  return { get: async key => (await storage()).get(key), set: async (key, value) => (await storage()).set(key, value),
    delete: async key => (await storage()).delete(key), listKeys: async () => (await storage()).listKeys() };
}

async function initialize(sandbox: ReturnType<typeof tvSources>) {
  const mediaStore = await openLibraryStore();
  const hub = createLibraryHub(sandbox.plugins, version, {
    nativeTransport: true, mediaStore, createId: createLibraryDeviceId,
    pauseDownloads: slot => mediaStore.downloads.pauseAccount(slot),
    locale: systemLocale(),
    async qualityNetwork() {
      const network = requireOptionalNativeModule<{ qualityNetwork?(): string }>('TVPlayback')?.qualityNetwork?.();
      if (network === 'metered' || network === 'standard') return network;
    },
  });
  await hub.restorePersistedState();
  return Object.assign(hub, { downloads: deviceDownloads(hub, mediaStore) });
}

let current: { ready: ReturnType<typeof initialize>; sandbox: ReturnType<typeof tvSources>; initialized: boolean } | undefined;
let retiring = Promise.resolve();
export function openLibrary() {
  if (!current) {
    const sandbox = tvSources(sources, tvPluginHost);
    const ready = retiring.then(() => initialize(sandbox)).then(hub => {
      if (current?.sandbox === sandbox) current.initialized = true;
      return hub;
    }).catch(async error => {
      if (current?.sandbox === sandbox) current = undefined;
      await sandbox.close();
      throw error;
    });
    current = { sandbox, ready, initialized: false };
  }
  return current.ready;
}

export function closeLibrary() {
  const previous = current;
  if (!previous) return;
  current = undefined;
  retiring = (async () => {
    // Let an active player report its final position. A stalled provider cannot retain the screen.
    const deadline = setTimeout(() => { void previous.sandbox.close(); }, 20000);
    try {
      if (!previous.initialized) await previous.sandbox.close();
      await (await previous.ready).close();
    } finally { clearTimeout(deadline); await previous.sandbox.close(); }
  })().catch(() => {});
}
