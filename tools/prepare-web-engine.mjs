import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pin from '../packages/libmedia-custom/engine.json' with { type: 'json' };
import { playerPatch, playerRevision } from '../packages/libmedia-custom/player-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const work = join(root, '.test-input', 'web-engine', playerRevision);
await mkdir(work, { recursive: true });
function checkout(folder, repository, revision) {
  const cwd = join(work, folder);
  if (!existsSync(join(cwd, '.git'))) {
    execFileSync('git', ['init', cwd], { stdio: 'inherit' });
    execFileSync('git', ['fetch', '--depth=1', 'https://github.com/' + repository + '.git', revision], { cwd, stdio: 'inherit' });
    execFileSync('git', ['checkout', '--detach', revision], { cwd, stdio: 'inherit' });
  }
  if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim() !== revision) throw Error('Unexpected checkout: ' + cwd);
  return cwd;
}
const engine = checkout('libmedia', pin.repository, pin.revision);
const ready = join(work, 'player-built');
if (!existsSync(ready) || !existsSync(join(engine, 'dist/avplayer/avplayer.js'))) {
  if (spawnSync('git', ['apply', '--reverse', '--check', playerPatch], { cwd: engine }).status !== 0) {
    execFileSync('git', ['apply', '--index', playerPatch], { cwd: engine, stdio: 'inherit' });
  }
  execSync('npm ci --ignore-scripts --legacy-peer-deps', { cwd: engine, stdio: 'inherit' });
  execSync('pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts', { cwd: join(engine, 'packages/cheap'), stdio: 'inherit' });
  execSync('npm run build-avplayer', { cwd: engine, stdio: 'inherit' });
  await writeFile(ready, playerRevision + '\n');
}
if (process.argv.includes('--full')) {
  checkout('FFmpeg', pin.ffmpeg.repository, pin.ffmpeg.revision);
  const out = join(work, 'wasm');
  await mkdir(out, { recursive: true });
  const userArgs = typeof process.getuid === 'function' && typeof process.getgid === 'function'
    ? ['--user', `${process.getuid()}:${process.getgid()}`]
    : [];
  for (const variant of ['baseline', 'atomic', 'simd', '64']) {
    execFileSync('docker', ['run', '--rm', ...userArgs, '-v', resolve(work) + ':/work', '-w', '/work/libmedia',
      '-e', 'EMSDK=/emsdk', '-e', 'LIBMEDIA_DIST=/work/wasm', '-e', 'BUILD_JOBS=4', pin.toolchain,
      'bash', 'build/build-wasm-all.sh', variant], { stdio: 'inherit' });
    const manifest = execFileSync(process.execPath, [join(root, 'tools/inspect-decoders.ts'), engine, out, variant], { cwd: root });
    await writeFile(join(out, 'manifest-' + variant + '.json'), manifest);
  }
}
console.log('Player assets: ' + join(engine, 'dist'));
if (existsSync(join(work, 'wasm'))) console.log('Codec assets: ' + join(work, 'wasm'));
