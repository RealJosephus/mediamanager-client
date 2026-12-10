import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stageDepthPackages } from '../../tools/quest-depth-plugins.mjs';
import { fixtureId, makeDepthFixture } from './quest-depth-fixture.mjs';

test('incremental APK staging removes retired assets and rejects cross-package declarations before replacing the inventory', async t => {
  const work = await mkdtemp(join(tmpdir(), 'quest-staging-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const root = join(work, 'packages'), assets = await makeDepthFixture(work);
  const catalog = join(assets, 'spatial-depth/catalog.json');
  const inventory = await readFile(catalog, 'utf8');
  assert.deepEqual(JSON.parse(inventory).map(p => p.id), [fixtureId, 'zipdepth']);
  const staged = join(assets, 'spatial-depth', fixtureId);
  await writeFile(join(staged, 'retired.frag'), 'old build');
  await stageDepthPackages(root, assets);
  assert.equal(await readFile(catalog, 'utf8'), inventory);
  await assert.rejects(access(join(staged, 'retired.frag')), { code: 'ENOENT' });
  const path = join(root, fixtureId, 'manifest.json'), manifest = JSON.parse(await readFile(path, 'utf8'));
  await symlink(join(root, 'zipdepth'), join(root, fixtureId, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const change of [{ id: 'zipdepth' }, { entry: '../zipdepth/depth.mjs' },
    { assets: ['../zipdepth/model.json'] }, { assets: ['linked/model.json'] }, { assets: ['undeclared/missing.comp'] }]) {
    await writeFile(path, JSON.stringify({ ...manifest, ...change }));
    await assert.rejects(stageDepthPackages(root, assets));
    assert.equal(await readFile(catalog, 'utf8'), inventory);
    assert.equal(JSON.parse(await readFile(join(staged, 'manifest.json'))).id, fixtureId);
  }
  assert.deepEqual((await readdir(join(assets, 'spatial-depth'))).sort(), ['catalog.json', fixtureId, 'zipdepth']);
});
