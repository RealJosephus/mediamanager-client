import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { lstat, mkdir, readdir, statfs, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

// Measure only disposable CI fixtures. PG lives in a service container.
// Allocated file bytes can double-count reflinks. Free space also sees
// unrelated activity and open temporary files. Neither is a peak guarantee.
export async function watchHandoff(work, artwork, name) {
  const output = process.env.MM_SETUP_SCREENSHOTS;
  if (!output) return async () => {};
  const { Client } = createRequire(join(process.env.MEDIAMANAGER_SERVER_ROOT, 'package.json'))('pg');
  const pg = new Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  await pg.connect();
  const devices = new Map(), samples = [];
  let started, writing, failure;
  async function sample() {
    const volumes = {}, seen = new Set();
    async function visit(file) {
      try {
        const info = await lstat(file);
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
          for (const entry of await readdir(file)) await visit(join(file, entry));
          return;
        }
        if (!info.isFile()) return;
        const local = '/' + relative(work, file).split(sep).join('/');
        const catalog = /\/(?:library|users|jellyfin|postgres-input)\.db(?:-wal|-shm|-journal)?$/.test(local);
        const category = file.startsWith(artwork + sep) ? 'activeArtwork' :
          /\/(?:metadata|source-metadata|input-metadata|template-metadata)\//.test(local) ? 'extraArtwork' :
          catalog && local.includes('/.mediamanager-exchange/') ? 'retainedCatalog' :
          catalog && /\/(?:\.staging|\.mm-exchange-[a-f0-9]+)\//.test(local) ? 'buildingCatalog' :
          catalog ? 'installationCatalogs' :
          local.includes('/.mediamanager-exchange/origin/') ? 'privateReturnFiles' :
          local.includes('/.mediamanager-exchange/') ? 'exchangeRecords' : 'other';
        const { logical, allocated } = volumes[device];
        logical[category] = (logical[category] ?? 0) + info.size;
        allocated[category] = (allocated[category] ?? 0) + info.blocks * 512;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
    await visit(work);
    const result = await pg.query("SELECT pg_database_size(current_database())::text AS size, " +
      "pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::text AS wal");
    const { size, wal } = result.rows[0];
    started ??= BigInt(wal);
    samples.push({ time: Date.now(), volumes, databaseBytes: Number(size), walWritten: Number(BigInt(wal) - started) });
  }
  try { await sample(); } catch (error) { await pg.end(); throw error; }
  const timer = setInterval(() => {
    if (!writing && !failure) writing = sample().catch(error => { failure = error; }).finally(() => { writing = undefined; });
  }, 200);
  return async completed => {
    clearInterval(timer);
    try {
      await writing;
      if (failure) throw failure;
      await sample();
      await mkdir(output, { recursive: true });
      await writeFile(join(output, name + '-space.json'), JSON.stringify({ completed, intervalMs: 200,
        scope: 'Workspace files per device, PostgreSQL service database size and cluster WAL delta. Sampled, not a hard peak.',
        samples }, null, 2) + '\n');
      if (completed) {
        for (const row of samples) for (const { logical } of Object.values(row.volumes)) {
          assert.equal(logical.extraArtwork ?? 0, 0, 'Another artwork tree appeared during handoff');
          assert.equal(logical.retainedCatalog ?? 0, 0, 'A complete return catalog was copied into the receipt');
        }
      }
    } finally { await pg.end(); }
  };
}
