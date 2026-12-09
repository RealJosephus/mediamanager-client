import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { attachEngine, enginePath } from './engine-assets.mjs';

const publicAssets = ['manifest.webmanifest', 'app-icon.svg', 'app-icon-180.png', 'app-icon-192.png', 'app-icon-512.png'];
const resolve = createRequire(import.meta.url).resolve;
const pdfDist = dirname(resolve('pdfjs-dist/package.json'));
const archiveDist = dirname(resolve('libarchive.js'));

async function readerAssets() {
  const files = new Map([
    ['readers/archive/worker-bundle.js', join(archiveDist, 'worker-bundle.js')],
    ['readers/archive/libarchive.wasm', join(archiveDist, 'libarchive.wasm')],
    ['readers/archive/LICENSE', join(archiveDist, '..', 'LICENSE')],
    ['readers/pdf/pdf.worker.mjs', join(pdfDist, 'legacy', 'build', 'pdf.worker.mjs')],
    ['readers/pdf/LICENSE', join(pdfDist, 'LICENSE')],
  ]);
  for (const directory of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) {
    for (const entry of await readdir(join(pdfDist, directory), { withFileTypes: true })) {
      if (entry.isFile()) files.set('readers/pdf/' + directory + '/' + entry.name, join(pdfDist, directory, entry.name));
    }
  }
  return files;
}

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { license: { fileName: 'THIRD-PARTY-NOTICES.md' } },
  define: { __MM_ENGINE_PATH__: JSON.stringify(enginePath) },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  },
  plugins: [tailwind(), { name: 'local-player-engine', configureServer: attachEngine, configurePreviewServer: attachEngine }, {
    name: 'book-reader-assets',
    async configureServer(server) {
      const files = await readerAssets();
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname.replace(/^\//, '');
        const asset = files.get(path);
        if (!asset) { next(); return; }
        response.setHeader('Content-Type', path.endsWith('.mjs') || path.endsWith('.js') ? 'text/javascript'
          : path.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        response.end(await readFile(asset));
      });
    },
  }, {
    name: 'offline-player-shell',
    enforce: 'post',
    async generateBundle(_, bundle) {
      this.emitFile({ type: 'asset', fileName: 'LICENSE', source: await readFile(new URL('../../LICENSE', import.meta.url)) });
      const shell = new Set(['index.html', ...publicAssets]);
      function include(path: string) {
        if (shell.has(path)) return;
        shell.add(path);
        const entry = bundle[path];
        if (entry?.type !== 'chunk') return;
        for (const asset of entry.viteMetadata?.importedCss ?? []) shell.add(asset);
        for (const asset of entry.viteMetadata?.importedAssets ?? []) shell.add(asset);
        for (const imported of entry.imports) include(imported);
      }
      for (const entry of Object.values(bundle)) if (entry.type === 'chunk' && entry.isEntry) include(entry.fileName);
      const assets = [...shell].sort();
      const reader = await readerAssets();
      const lazy = [...new Set([...Object.keys(bundle).filter(path => !shell.has(path)), ...reader.keys()])].sort();
      const hash = createHash('sha256');
      for (const path of [...assets, ...lazy]) {
        const entry = bundle[path];
        hash.update(path);
        if (entry) hash.update(entry.type === 'chunk' ? entry.code : entry.source);
        else if (reader.has(path)) {
          const source = await readFile(reader.get(path)!);
          hash.update(source);
          this.emitFile({ type: 'asset', fileName: path, source });
        } else hash.update(await readFile(new URL('./public/' + path, import.meta.url)));
      }
      const worker = await readFile(new URL('./src/offline-worker.js', import.meta.url), 'utf8');
      hash.update(worker).update(enginePath);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source:
        'const revision=' + JSON.stringify(hash.digest('hex')) + ', files=' + JSON.stringify(assets) +
        ', lazyFiles=' + JSON.stringify(lazy) + ', enginePath=' + JSON.stringify(enginePath) + ';\n' + worker });
    },
  }],
});
