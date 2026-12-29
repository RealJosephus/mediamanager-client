import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { ClientMediaStore, initializeSchema, playbackPluginStorage } from '../../packages/sqlite-engine/src/index.ts';

const [file, address, profile] = process.argv.slice(2);
const directory = profile === 'directory';
const plugin = new URL(directory ? '../../packages/plugins/source-alist/' : '../../packages/plugins/source-mediamanager/', import.meta.url);
const { connectSource, restoreSource } = await import(new URL('catalog.mjs', plugin));
const database = new DatabaseSync(file);
try {
  const sqlite = {
    exec: sql => database.exec(sql),
    query: (sql, values = []) => database.prepare(sql).all(...values),
    run: (sql, values = []) => { database.prepare(sql).run(...values); },
  };
  const manifest = JSON.parse(await readFile(new URL('manifest.json', plugin), 'utf8'));
  await initializeSchema(sqlite, await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  const hub = createLibraryHub([{ manifest, connect: connectSource, restore: restoreSource }], '0.1.0', { mediaStore: new ClientMediaStore(sqlite) });
  if (directory) await hub.setPluginEnabled(manifest.id, true);
  const viewer = await hub.connectSlot({ pluginId: manifest.id, deviceId: 'tv-library-fixture', values: {
    address, username: 'viewer', password: directory ? 'tv-files' : 'tv-fixture-password',
  } });
  await hub.selectSlot(viewer.slotId);
  if (!directory) {
    const provider = JSON.parse(await readFile(new URL('../../packages/plugins/danmaku-dandanplay/manifest.json', import.meta.url), 'utf8'));
    await playbackPluginStorage(new ClientMediaStore(sqlite), provider.id, viewer.slotId)
      .set('connection', JSON.stringify({ service: 'misaka', address, token: 'tv-comments' }));
    await new ClientMediaStore(sqlite).scopedPluginStorage(provider.id, 'local')
      .set('connection', JSON.stringify({ service: 'misaka', address, token: 'tv-local' }));
    const legacy = createHash('sha256').update(JSON.stringify([provider.id + '/local', 'filters'])).digest('hex');
    await writeFile(join(dirname(file), legacy + '.json'), JSON.stringify({
      rules: [{ id: '0', kind: 'mode', enabled: true, pattern: 'scroll' }], offset: 0,
    }));
  }
} finally { database.close(); }
