import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pin from '../packages/libmedia-custom/engine.json' with { type: 'json' };
import { currentBuild, resolvePlayerRevision } from '../packages/libmedia-custom/player-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fresh = process.argv.includes('--fresh-player');
const playerRevision = resolvePlayerRevision();
const work = fresh ? resolve(process.argv[process.argv.indexOf('--fresh-player') + 1])
  : join(root, '.test-input', 'web-engine', playerRevision);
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
const engine = checkout('libmedia', pin.repository, playerRevision);
const ready = join(work, 'player-built');
if (fresh && existsSync(ready)) throw Error('A fresh release player requires an empty work directory');
const playerFiles = ['avplayer.js', 'pgs.js'].map(name => join(engine, 'dist/avplayer', name));
if (!existsSync(ready) || playerFiles.some(path => !existsSync(path))) {
  if (fresh) {
    // html2js belongs to the separate template/UI build and has no distribution
    // license in its published package. Keep it out of the standalone player's offline cache.
    const pkg = JSON.parse(await readFile(join(engine, 'package.json'), 'utf8'));
    const lock = JSON.parse(await readFile(join(engine, 'package-lock.json'), 'utf8'));
    if (pkg.devDependencies.html2js !== '^0.2.0' || lock.packages['node_modules/html2js'].version !== '0.2.0') {
      throw Error('Review the template compiler dependencies for this libmedia revision');
    }
    delete pkg.devDependencies.html2js;
    delete lock.packages[''].devDependencies.html2js;
    delete lock.packages['node_modules/html2js'];
    await writeFile(join(engine, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    await writeFile(join(engine, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  }
  execSync('npm ci --ignore-scripts --legacy-peer-deps', { cwd: engine, stdio: 'inherit' });
  execSync('pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts', { cwd: join(engine, 'packages/cheap'), stdio: 'inherit' });
  if (fresh && existsSync(join(engine, 'dist/avplayer'))) {
    await rename(join(engine, 'dist/avplayer'), join(work, 'upstream-avplayer'));
  }
  execSync('npm run build-avplayer', { cwd: engine, stdio: 'inherit' });
  if (playerFiles.some(path => !existsSync(path))) throw Error('Missing AVPlayer or its PGS decoder');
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
if (!fresh) await writeFile(currentBuild, playerRevision + '\n');
console.log('Player assets: ' + join(engine, 'dist'));
if (existsSync(join(work, 'wasm'))) console.log('Codec assets: ' + join(work, 'wasm'));
