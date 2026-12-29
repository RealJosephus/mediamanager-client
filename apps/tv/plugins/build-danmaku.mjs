import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { packagedPrograms, portablePlugin } from '../../../tools/portable-plugin.mjs';
import { releaseInputs } from '../../../tools/release/vite-inputs.mjs';

// Each provider gets its own bytecode image. Metro never evaluates its entry in the app VM.
const require = createRequire(import.meta.url);
const compiler = require.resolve('hermes-compiler/package.json', { paths: [path.dirname(require.resolve('react-native/package.json'))] });
const bin = { win32: 'win64-bin/hermesc.exe', darwin: 'osx-bin/hermesc', linux: 'linux64-bin/hermesc' }[process.platform];
const output = path.resolve(process.env.TV_PLUGIN_OUTPUT ?? path.join(import.meta.dirname, '../.expo/danmaku'));
const adapters = { danmaku: 'entry.mjs', 'video-mask': 'mask-entry.mjs', source: 'source-entry.mjs',
  'video-shader': 'shader-entry.mjs', 'playback-filter': 'filter-entry.mjs' };
// Expo injects this script before the RN bundle. Each private heap needs its own copy.
const streams = readFileSync(require.resolve('expo/virtual/streams.js'), 'utf8');
const inventory = process.argv[2] === '--inventory';
async function* programs() {
  if (inventory) {
    yield* packagedPrograms(process.argv[3], slot => Object.hasOwn(adapters, slot));
    return;
  }
  for (const manifestPath of process.argv.slice(2)) yield { manifestPath, program: await portablePlugin(manifestPath) };
}
const built = [];
mkdirSync(output, { recursive: true });
for await (const { manifestPath, program: { manifest, code } } of programs()) {
  const isolate = adapters[manifest.slot];
  if (!isolate) throw new Error('Unsupported TV plugin slot: ' + manifest.slot);
  const [bundle] = await build({ configFile: false, publicDir: false, logLevel: 'error', plugins: [...releaseInputs(manifest.id), {
      name: 'tv-portable-provider',
      resolveId(id) { if (id === 'tv:provider') return '\0tv:provider'; },
      load(id) { if (id === '\0tv:provider') return code; },
    }],
    resolve: { mainFields: ['module', 'main'], conditions: ['import'] },
    build: { write: false, target: 'es2019', minify: false, rolldownOptions: { platform: 'neutral' },
      lib: { entry: path.join(import.meta.dirname, '../isolate', isolate), name: 'TVPlugin', formats: ['iife'] } },
  });
  const name = path.basename(path.dirname(path.resolve(manifestPath)));
  const js = path.join(output, name + '.js'), hbc = path.join(output, name + '.hbc');
  writeFileSync(js, '(function (Promise) {\n' + streams + '\n})(globalThis.Promise);\n' + bundle.output[0].code);
  const executable = path.join(path.dirname(compiler), 'hermesc', bin);
  const flags = ['-O', '-g0', '-max-diagnostic-width=120', '-emit-async-break-check', '-emit-binary', '-out', hbc, js];
  execFileSync(executable, flags);
  const bytes = readFileSync(hbc);
  writeFileSync(path.join(output, name + '.bundle.js'), 'module.exports = ' + JSON.stringify(bytes.toString('base64')) + ';\n');
  if (inventory) built.push(manifest);
  if (process.env.MM_RELEASE_EVIDENCE) {
    const dir = path.join(process.env.MM_RELEASE_EVIDENCE, 'hermes');
    const sha = data => createHash('sha256').update(data).digest('hex');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ compiler: require(compiler).version,
      compilerSha256: sha(readFileSync(executable)), flags, inputSha256: sha(readFileSync(js)), sha256: sha(bytes) }));
  }
}
if (inventory) process.stdout.write(JSON.stringify(built));
