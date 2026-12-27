import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import pin from '../../packages/libmedia-custom/engine.json' with { type: 'json' };
import { preparedRevision } from '../../packages/libmedia-custom/player-build.mjs';
import { enginePath } from '../../apps/web/engine-assets.mjs';

const [engine, variants, destination] = process.argv.slice(2).map(p => resolve(p));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const revision = preparedRevision();
assert.equal(git(engine, 'rev-parse', 'HEAD'), revision);
git(engine, 'diff', '--exit-code', 'HEAD', '--', 'packages', 'build');
const root = join(destination, enginePath);
await mkdir(root, { recursive: false });
await mkdir(join(root, 'avplayer'));
const player = (await readdir(join(engine, 'dist/avplayer'))).filter(f => /^[\w.-]+\.js$/.test(f));
assert(player.includes('avplayer.js') && player.includes('pgs.js'));
const shipped = player.map(name => 'avplayer/' + name);
for (const name of player) await copyFile(join(engine, 'dist/avplayer', name), join(root, 'avplayer', name));
for (const [variant, suffix] of Object.entries({ baseline: '', atomic: '-atomic', simd: '-simd', '64': '-64' })) {
  const dir = join(variants, variant);
  const manifest = JSON.parse(await readFile(join(dir, 'config/modules.json')));
  assert.equal(manifest.variant, variant);
  assert.equal(manifest.clientRevision, git('.', 'rev-parse', 'HEAD'));
  assert.equal(manifest.engineRevision, revision);
  assert.deepEqual(manifest.ffmpeg, pin.ffmpeg);
  assert.equal(manifest.toolchain, pin.toolchain);
  const expected = [...pin.decoders.map(d => 'decode/' + d), 'resample/resample', 'scale/scale', 'stretchpitch/stretchpitch']
    .map(name => name + suffix + '.wasm').sort();
  assert.deepEqual(manifest.artifacts.map(a => a.file).sort(), expected);
  for (const { file, bytes, sha256 } of manifest.artifacts) {
    const src = join(dir, 'output', file), data = await readFile(src);
    assert.equal(data.length, bytes, file);
    assert.equal(createHash('sha256').update(data).digest('hex'), sha256, file);
    await mkdir(dirname(join(root, file)), { recursive: true });
    await copyFile(src, join(root, file));
    shipped.push(file);
  }
}
const worker = await readFile(join(destination, 'sw.js'), 'utf8');
assert(worker.includes('enginePath=' + JSON.stringify(enginePath)), 'Service worker points to another engine');
assert(worker.includes('engineFiles=' + JSON.stringify(shipped.sort())), 'Offline engine inventory differs from the release');
console.log(root);
