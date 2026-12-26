import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createPluginRuntimeRegistry, type RawDiscoveredPlugin } from '../../packages/host-core/src/index.ts';
import { createPlaybackFilterCatalog, watchCrop, type FilterCommand, type FilterTarget } from '../../packages/host-core/src/playback-filters.ts';
import type { VideoEdgeProfile } from '../../packages/plugin-sdk/src/index.ts';

const root = new URL('../../packages/plugins/standard-playback-filters/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
const standard: RawDiscoveredPlugin = { manifest, loadModule: () => import(new URL(manifest.entry, root).href) };

test('filter providers require explicit selection and execute only supported, bounded operations', async () => {
  const alternate: RawDiscoveredPlugin = {
    manifest: { ...manifest, id: 'alternate-eq', name: 'Alternate', defaultEnabled: true },
    loadModule: async () => ({ listPlaybackFilters: () => [
      { id: 'bass', name: 'Bass', group: 'Tone', operation: { kind: 'equalizer', frequencyHz: 120, q: 1, gainDb: 2 } },
      { id: 'unsafe', name: 'Excessive gain', group: 'Tone', operation: { kind: 'equalizer', frequencyHz: 120, q: 1, gainDb: 99 } },
    ] }),
  };
  const registry = createPluginRuntimeRegistry([standard, alternate], { availableHostCapabilities: new Set(['playbackFilter']) });
  for (const p of registry.listPlugins('playback-filter')) {
    assert.equal(p.enabled, false);
    await assert.rejects(registry.listPlaybackFilters(p.id), /forbidden/);
  }
  const catalog = createPlaybackFilterCatalog([standard, alternate]);
  assert.deepEqual(catalog.providers.map(p => p.id).sort(), ['alternate-eq', manifest.id]);
  assert.deepEqual((await catalog.plans(manifest.id, ['resample'])).map(p => p.id), ['oversample', 'mitchell']);
  assert.deepEqual((await catalog.plans('alternate-eq', ['equalizer'])).map(p => [p.id, p.group]), [['bass', 'Tone']]);
  assert.deepEqual(await catalog.plans('alternate-eq', ['crop']), []);
});

test('standard detector measures symmetric hard bars in source pixels and rejects darkness and gradual edges', async () => {
  const catalog = createPlaybackFilterCatalog([standard]);
  await catalog.plans(manifest.id, ['crop']);
  const line = (n: number, before: number, after: number) => Array.from({ length: n }, (_, i) => i < before || i >= n - after ? 5 : 180);
  const detect = (rows: number[], columns = line(256, 0, 0)) =>
    catalog.detect(manifest.id, 'hard-bars', { rows, columns, width: columns.length, height: rows.length, epoch: 0, pts: 1 });
  assert.deepEqual(await detect(line(192, 35, 35), line(256, 15, 15)), { left: 15, right: 15, top: 35, bottom: 35 });
  assert.deepEqual(await detect(line(192, 0, 35)), { left: 0, right: 0, top: 0, bottom: 0 });
  assert.deepEqual(await detect(Array.from({ length: 192 }, (_, i) => Math.min(140, i * 2, (191 - i) * 2))), { left: 0, right: 0, top: 0, bottom: 0 });
  assert.equal(await detect(Array(192).fill(0)), null);
});

test('crop changes require consecutive distinct source frames in the same epoch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const commands: FilterCommand[] = [];
  let frame: VideoEdgeProfile = { width: 256, height: 192, rows: [], columns: [], epoch: 1, pts: 0 };
  const plan = (await createPlaybackFilterCatalog([standard]).plans(manifest.id, ['crop']))[0]!;
  const target: FilterTarget = { kinds: ['crop'], async execute(cmd) {
    if (cmd.type === 'sample') return { ...frame };
    commands.push(cmd);
    return null;
  } };
  const scope = new AbortController();
  t.after(() => scope.abort());
  // A detector may only return insets. Extra plugin fields cannot become commands or replace the source identity.
  watchCrop(target, plan, async (_plugin, _preset, profile) => {
    Object.assign(profile, { width: 999, height: 888, epoch: -1, pts: 100 });
    return { left: 0, right: 2, top: 34, bottom: 31, type: 'set', epoch: -1 };
  }, scope.signal, () => assert.fail('Unexpected crop failure'));
  const advance = async (epoch: number, pts: number) => {
    frame = { ...frame, epoch, pts };
    t.mock.timers.tick(450);
    await setImmediate();
  };
  await setImmediate();
  await advance(1, 0);
  await advance(1, 0.5);
  await advance(2, 0);
  await advance(2, 0.5);
  assert.deepEqual(commands, []);
  await advance(2, 1);
  assert.deepEqual(commands, [{ type: 'insets', width: 256, height: 192, epoch: 2, pts: 1, left: 0, right: 2, top: 34, bottom: 31 }]);
  // Adaptive streams can change resolution without advancing the timestamp.
  frame = { ...frame, width: 512, height: 384 };
  await advance(2, 1);
  await advance(2, 1.5);
  assert.equal(commands.length, 1);
  await advance(2, 2);
  assert.deepEqual(commands[1], { type: 'insets', width: 512, height: 384, epoch: 2, pts: 2, left: 0, right: 2, top: 34, bottom: 31 });
  scope.abort();
  await advance(2, 1.5);
  assert.equal(commands.length, 2);
});
