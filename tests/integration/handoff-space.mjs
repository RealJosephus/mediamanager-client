import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lstat, mkdir, readdir, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

export function handoffCategory(local, active) {
  if (active) return 'activeArtwork';
  // Every running installation writes the SDK's metadata exports under
  // node_modules. Count those modules even in a staged or retained instance.
  if (/\/data\/plugins\/node\/node_modules\/@mediamanager\/plugin-sdk\/metadata\/[\w-]+\.js$/.test(local))
    return 'pluginModules';
  const receipt = local.includes('/.mediamanager-exchange/');
  if (/\/\.mediamanager-[a-f0-9-]{36}\.db(?:-wal|-shm|-journal)?$/.test(local)) return 'buildingCatalog';
  if (/\/(?:library|users|jellyfin|postgres-input)\.db(?:-wal|-shm|-journal)?$/.test(local)) {
    if (receipt) return 'retainedCatalog';
    if (/\/(?:\.staging|\.mm-exchange-[a-f0-9]+)\//.test(local)) return 'buildingCatalog';
    return 'installationCatalogs';
  }
  if (/\/(?:source-|input-|template-|inactive-)?metadata\//.test(local)) return 'extraArtwork';
  if (local.includes('/.mediamanager-exchange/origin/')) return 'privateReturnFiles';
  return receipt ? 'exchangeRecords' : 'other';
}

export function receiverCategory(local) {
  if (/^\/(?:returned\.db|returned-server\/instance\/data\/data\/jellyfin\.db)$/.test(local)) return 'deliveredCatalog';
  if (/^\/returned-server\/\.receiving\/data\/data\/jellyfin\.db$/.test(local)) return 'buildingCatalog';
  if (local === '/returned-server/.incoming') return 'incomingFile';
  if (/^\/returned-server\/(?:instance|\.receiving)\/data\/metadata\//.test(local)) return 'destinationArtwork';
  if (/^\/returned-server\/(?:transfer|catalog)\.json$/.test(local)) return 'deliveryRecords';
  return handoffCategory(local, false);
}

// Measure only disposable CI fixtures. PG lives in a service container.
// Allocated file bytes can double-count reflinks. Free space also sees
// unrelated activity and open temporary files. Neither is a peak guarantee.
export async function watchHandoff(work, artwork, name, receiver) {
  const output = process.env.MM_SETUP_SCREENSHOTS;
  if (!output) return async () => {};
  const { Client } = createRequire(join(process.env.MEDIAMANAGER_SERVER_ROOT, 'package.json'))('pg');
  const pg = new Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  await pg.connect();
  const devices = new Map(), samples = [];
  const externalArtwork = !artwork.startsWith(work + sep);
  let started, writing, failure;
  // Read relation sizes at the boundaries only. Avoid taking table locks
  // during the conversion, when new schemas may be under construction.
  const schemas = new Map();
  async function schemaSizes() {
    const result = await pg.query("SELECT n.nspname, sum(pg_table_size(c.oid)) AS tables, " +
      "sum(pg_indexes_size(c.oid)) AS indexes FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid " +
      "WHERE c.relkind IN ('r','m') AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','public') " +
      "GROUP BY n.nspname ORDER BY n.nspname");
    const sizes = {};
    for (const row of result.rows) {
      if (!schemas.has(row.nspname)) schemas.set(row.nspname, 'schema' + (schemas.size + 1));
      sizes[schemas.get(row.nspname)] = { tableBytes: Number(row.tables), indexBytes: Number(row.indexes) };
    }
    return sizes;
  }
  async function measure(root, destination) {
    const volumes = {}, seen = new Set();
    async function visit(file) {
      try {
        const info = await lstat(file, { bigint: true });
        const id = info.dev + '/' + info.ino;
        if (seen.has(id)) return;
        seen.add(id);
        if (!devices.has(info.dev)) devices.set(info.dev, 'volume' + (devices.size + 1));
        const device = devices.get(info.dev);
        if (!volumes[device]) {
          const fs = await statfs(file);
          volumes[device] = { availableBytes: fs.bavail * fs.bsize, allocated: {}, logical: {} };
        }
        if (info.isDirectory()) {
          for (const entry of await readdir(file)) {
            // Count only this delivery and its in-progress SQLite files.
            if (destination && file === root && entry !== basename(receiver.output) &&
                !/^\.mediamanager-[a-f0-9-]{36}\.db(?:-wal|-shm|-journal)?$/.test(entry)) continue;
            await visit(join(file, entry));
          }
          return;
        }
        if (!info.isFile()) return;
        const local = '/' + relative(root, file).split(sep).join('/');
        const category = destination ? receiverCategory(local) : handoffCategory(local, file.startsWith(artwork + sep));
        const { logical, allocated } = volumes[device];
        logical[category] = (logical[category] ?? 0) + Number(info.size);
        allocated[category] = (allocated[category] ?? 0) + Number(info.blocks) * 512;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
    await visit(root);
    if (!destination && externalArtwork) await visit(artwork);
    return volumes;
  }
  async function sample(boundary = false) {
    const [volumes, receiving] = await Promise.all([measure(work, false), receiver && measure(dirname(receiver.output), true)]);
    const result = await pg.query("SELECT pg_database_size(current_database())::text AS size, " +
      "pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::text AS wal");
    const { size, wal } = result.rows[0];
    started ??= BigInt(wal);
    samples.push({ time: Date.now(), volumes, receiving, databaseBytes: Number(size), walWritten: Number(BigInt(wal) - started),
      ...boundary && { schemas: await schemaSizes() } });
  }
  try { await sample(true); } catch (error) { await pg.end(); throw error; }
  const timer = setInterval(() => {
    if (!writing && !failure) writing = sample().catch(error => { failure = error; }).finally(() => { writing = undefined; });
  }, 200);
  return async completed => {
    clearInterval(timer);
    try {
      await writing;
      if (failure) throw failure;
      await sample(true);
      await mkdir(output, { recursive: true });
      await writeFile(join(output, name + '-space.json'), JSON.stringify({ completed, intervalMs: 200,
        scope: 'Workspace and receiver files per device, PostgreSQL database size and WAL delta, initial and final schema sizes. Samples can miss short-lived files.',
        samples }, null, 2) + '\n');
      if (completed) {
        assert.ok(Object.keys(samples[0].schemas).length);
        if (externalArtwork) {
          for (const { volumes } of [samples[0], samples.at(-1)]) {
            const disks = Object.values(volumes);
            assert.equal(disks.length, 2);
            const photos = disks.find(disk => disk.logical.activeArtwork > 0);
            const catalogs = disks.find(disk => disk.logical.installationCatalogs > 0);
            assert.ok(photos && catalogs && photos !== catalogs);
            assert.equal(photos.logical.installationCatalogs, undefined);
            assert.equal(catalogs.logical.activeArtwork, undefined);
          }
        }
        for (const row of samples) for (const { logical } of Object.values(row.volumes)) {
          assert.equal(logical.extraArtwork ?? 0, 0, 'Another artwork tree appeared during handoff');
          assert.equal(logical.retainedCatalog ?? 0, 0, 'A complete return catalog was copied into the receipt');
          if (receiver) assert.equal(logical.buildingCatalog ?? 0, 0, 'A sending volume staged a database');
        }
        if (receiver) {
          const sum = (row, field) => Object.values(row.receiving).reduce((total, volume) => total + (volume.logical[field] ?? 0), 0);
          for (const row of samples) {
            assert.equal(sum(row, 'extraArtwork'), 0);
            assert.equal(sum(row, 'retainedCatalog'), 0);
          }
          const final = samples.at(-1);
          assert.ok(sum(final, 'deliveredCatalog') > 0);
          assert.equal(sum(final, 'buildingCatalog') + sum(final, 'incomingFile'), 0);
          assert.equal(sum(final, 'destinationArtwork') > 0, receiver.wholeInstance);
          assert.equal(sum(final, 'deliveryRecords') > 0, receiver.wholeInstance);
        }
      }
    } finally { await pg.end(); }
  };
}
