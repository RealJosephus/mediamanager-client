import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'vite';

// Each provider gets its own bytecode image. Metro never evaluates its entry in the app VM.
const require = createRequire(import.meta.url);
const compiler = require.resolve('hermes-compiler/package.json', { paths: [path.dirname(require.resolve('react-native/package.json'))] });
const bin = { win32: 'win64-bin/hermesc.exe', darwin: 'osx-bin/hermesc', linux: 'linux64-bin/hermesc' }[process.platform];
const output = path.resolve(import.meta.dirname, '../.expo/danmaku');
mkdirSync(output, { recursive: true });
for (const [index, manifestPath] of process.argv.slice(2).entries()) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = path.resolve(path.dirname(manifestPath), manifest.entry);
  const isolate = manifest.slot === 'video-mask' ? 'mask-entry.mjs' : 'entry.mjs';
  const [bundle] = await build({ configFile: false, publicDir: false, logLevel: 'error',
    resolve: { alias: { 'tv:danmaku-provider': entry }, mainFields: ['module', 'main'], conditions: ['import'] },
    build: { write: false, target: 'es2019', minify: false, rolldownOptions: { platform: 'neutral' },
      lib: { entry: path.join(import.meta.dirname, '../isolate', isolate), name: 'TVComments', formats: ['iife'] } },
  });
  const js = path.join(output, index + '.js'), hbc = path.join(output, index + '.hbc');
  writeFileSync(js, bundle.output[0].code);
  execFileSync(path.join(path.dirname(compiler), 'hermesc', bin), ['-O', '-g0', '-emit-async-break-check', '-emit-binary', '-out', hbc, js]);
  writeFileSync(path.join(output, index + '.bundle.js'), 'module.exports = ' + JSON.stringify(readFileSync(hbc).toString('base64')) + ';\n');
}
