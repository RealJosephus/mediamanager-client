import { createLibraryHub } from '@mediamanager/app-state/library';
import { buildDiscoveredSourcePlugins } from '@mediamanager/host-core';
import { ClientMediaStore, type SqlRow } from '@mediamanager/sqlite-engine';
import { schema, sources } from '@mediamanager/tv-library-bundle';
import { openAsync } from '@op-engineering/op-sqlite';
import { randomUUID } from 'expo-crypto';
import { Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import 'react-native-url-polyfill/auto';
import { version } from './package.json';

export const createLibraryDeviceId = () => randomUUID().replaceAll('-', '');

async function initialize() {
  const location = Platform.OS === 'ios' ? decodeURIComponent(new URL(Paths.cache.uri).pathname) : undefined;
  const connection = await openAsync({ name: 'mediamanager-library.sqlite3', ...(location ? { location } : {}) });
  try {
    await connection.execute('PRAGMA foreign_keys = ON');
    await connection.execute('PRAGMA busy_timeout = 5000');
    await connection.execute('PRAGMA journal_mode = WAL');
    await connection.executeBatch(schema.map(sql => [sql]));
    const store = new ClientMediaStore({
      async query(sql, values = []) { return (await connection.execute(sql, [...values])).rows as SqlRow[]; },
      async run(sql, values = []) { await connection.execute(sql, [...values]); },
    });
    const hub = createLibraryHub(buildDiscoveredSourcePlugins(sources), version, { mediaStore: store, createId: createLibraryDeviceId });
    await hub.restorePersistedState();
    return hub;
  } catch (error) {
    await connection.closeAsync();
    throw error;
  }
}

let opening: ReturnType<typeof initialize> | undefined;
export function openLibrary() {
  opening ??= initialize().catch(error => { opening = undefined; throw error; });
  return opening;
}
