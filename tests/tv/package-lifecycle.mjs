import assert from 'node:assert/strict';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Both platforms discover these packages outside the repository. Open a new
// runtime for every check, including the previous catalog after an upgrade.
export async function exercisePackageUpdates(directory, build, open) {
  const first = 'standard-playback-filters', other = 'stateful-filter';
  const here = import.meta.dirname;
  const firstDir = path.join(directory, first), otherDir = path.join(directory, other);
  await cp(path.resolve(here, '../../packages/plugins', first), firstDir, { recursive: true });
  await cp(path.join(here, 'plugin-fixtures/alternate-filter'), otherDir, { recursive: true });
  const original = await build();
  async function check(catalog, version, label, heap) {
    assert.deepEqual(catalog.map(p => [p.manifest.id, p.manifest.version]), [[first, version], [other, version]]);
    const port = open(catalog);
    try {
      assert.equal((await port.plans(first, ['resample']))[0].name, label);
      assert.equal((await port.plans(other, ['resample']))[0].name, heap);
    } finally { await port.close(); }
  }
  const edit = async (file, before, after) => {
    const source = await readFile(file, 'utf8');
    assert.ok(source.includes(before));
    await writeFile(file, source.replace(before, after));
  };
  for (const dir of [firstDir, otherDir]) await edit(path.join(dir, 'manifest.json'), '1.0.0', '2.0.0');
  await edit(path.join(firstDir, 'filters.mjs'), "'Oversample'", "'Updated sampler'");
  const entry = path.join(otherDir, 'provider.mjs');
  await edit(entry, 'listPlaybackFilters', 'unknownEntry');
  await assert.rejects(async () => build(), /Missing plugin entry point: listPlaybackFilters/);
  await check(original, '1.0.0', 'Oversample', 'Heap 1');
  await edit(entry, 'unknownEntry', 'listPlaybackFilters');
  await edit(entry, "'Heap '", "'Updated heap '");
  const updated = await build();
  await check(updated, '2.0.0', 'Updated sampler', 'Updated heap 1');
  await check(original, '1.0.0', 'Oversample', 'Heap 1');
  await check(await build(), '2.0.0', 'Updated sampler', 'Updated heap 1');
  await rm(firstDir, { recursive: true });
  await rm(otherDir, { recursive: true });
  assert.deepEqual(await build(), []);
}
