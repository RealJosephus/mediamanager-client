import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/vite';
import { build, defineConfig } from 'vite';
import { attachEngine, enginePath, offlineEngineFiles } from './engine-assets.mjs';
import { videoPluginAssets } from './mask-assets.mjs';
import { depthWorkerAssets } from '../../tools/quest-depth-plugins.mjs';
import { webPrograms } from '../../tools/portable-plugin.mjs';
import { releaseInputs } from '../../tools/release/vite-inputs.mjs';

const publicAssets = ['manifest.webmanifest', 'app-icon.svg', 'app-icon-180.png', 'app-icon-192.png', 'app-icon-512.png'];
const resolve = createRequire(import.meta.url).resolve;
const pdfDist = dirname(resolve('pdfjs-dist/package.json'));
const archiveDist = dirname(resolve('libarchive.js'));
const offlineWorkerFiles = new Set<string>();

async function localAssets() {
  const files = new Map([
    ...await videoPluginAssets('video-mask'),
    ...await videoPluginAssets('video-shader'),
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

// The subview has no module loader or access to the application origin.
// Bundle the shared GPU presenter into a lexical scope without a script tag.
const [renderer] = await build({
  configFile: false, publicDir: false, envFile: false, logLevel: 'error',
  build: { write: false, target: 'es2022', lib: {
    entry: fileURLToPath(new URL('./src/viewport-video.ts', import.meta.url)), name: 'FrameRenderer', formats: ['iife'],
  } },
});
const frameCode = renderer.output[0];
if (frameCode?.type !== 'chunk' || renderer.output.length !== 1 || frameCode.imports.length || frameCode.dynamicImports.length) {
  throw Error('Expected a standalone viewport renderer');
}
const rendererSource = '(() => {\n' + frameCode.code + '\nreturn FrameRenderer();\n})()';
const programs = await webPrograms();
const scripts = new Map([...programs.values()].map(({ file, code }) => [file, code]));
const index = Object.fromEntries([...programs].map(([id, program]) => {
  const pages: Record<string, string> = {};
  for (const [name, asset] of program.pageAssets) {
    scripts.set(asset.file, asset.source);
    pages[name] = asset.file;
  }
  return [id, { file: program.file, exports: program.exports, pages }];
}));

export default defineConfig({
  base: './',
  worker: { format: 'es', plugins: () => [...releaseInputs(), {
    name: 'offline-library-worker-assets',
    generateBundle(_, bundle) {
      if (!Object.values(bundle).some(entry => entry.type === 'chunk' && entry.isEntry
        && /(?:library-worker\.ts|provider-worker\.ts|bitmap-subtitle-worker\.[jt]s)$/.test(entry.facadeModuleId ?? ''))) return;
      for (const entry of Object.values(bundle)) {
        offlineWorkerFiles.add(entry.fileName);
        if (entry.type === 'chunk') for (const asset of entry.viteMetadata?.importedAssets ?? []) offlineWorkerFiles.add(asset);
      }
    },
  }] },
  build: { license: { fileName: 'THIRD-PARTY-NOTICES.md' } },
  define: { __MM_ENGINE_PATH__: JSON.stringify(enginePath), __MM_PROGRAMS__: JSON.stringify(index),
    __MM_FRAME_RENDERER__: JSON.stringify(rendererSource) },
  server: {
    headers: {
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  },
  plugins: [tailwind(), ...releaseInputs(), { name: 'local-player-engine', configureServer: attachEngine, configurePreviewServer: attachEngine }, {
    name: 'local-media-assets',
    async configureServer(server) {
      const files = await localAssets();
      const depthEntries = await depthWorkerAssets();
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname.replace(/^\//, '');
        if (scripts.has(path)) {
          response.setHeader('Content-Type', path.endsWith('.txt') ? 'text/plain' : 'text/javascript');
          response.end(scripts.get(path));
          return;
        }
        if (path.startsWith('spatial-depth/')) {
          const entry = depthEntries.get(decodeURIComponent(path));
          if (entry === undefined) { next(); return; }
          response.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'text/javascript');
          response.end(entry);
          return;
        }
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
      for (const [fileName, source] of await depthWorkerAssets()) this.emitFile({ type: 'asset', fileName, source });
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
      const reader = await localAssets();
      const pluginFiles = [...reader.keys()].filter(path => path.startsWith('plugins/')).sort();
      this.emitFile({ type: 'asset', fileName: 'plugins/assets.json', source: JSON.stringify(pluginFiles) });
      const lazy = [...new Set([...Object.keys(bundle).filter(path => !shell.has(path)), ...reader.keys(), ...scripts.keys()])].sort();
      const hash = createHash('sha256');
      for (const path of [...assets, ...lazy]) {
        const entry = bundle[path];
        hash.update(path);
        if (entry) hash.update(entry.type === 'chunk' ? entry.code : entry.source);
        else if (scripts.has(path)) {
          const source = scripts.get(path)!;
          hash.update(source);
          this.emitFile({ type: 'asset', fileName: path, source });
        } else if (reader.has(path)) {
          const source = await readFile(reader.get(path)!);
          hash.update(source);
          this.emitFile({ type: 'asset', fileName: path, source });
        } else hash.update(await readFile(new URL('./public/' + path, import.meta.url)));
      }
      const worker = await readFile(new URL('./src/offline-worker.js', import.meta.url), 'utf8');
      const playbackFiles = lazy.filter(path => scripts.has(path) || offlineWorkerFiles.has(path)
        || /^assets\/(?:wa-sqlite-async|ass-overlay|bitmap-overlay|jassub|libbitsub|default)-/.test(path));
      const engineFiles = await offlineEngineFiles();
      hash.update(worker).update(enginePath).update(JSON.stringify([playbackFiles, engineFiles]));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source:
        'const revision=' + JSON.stringify(hash.digest('hex')) + ', files=' + JSON.stringify(assets) +
        ', lazyFiles=' + JSON.stringify(lazy) + ', enginePath=' + JSON.stringify(enginePath)
        + ', playbackFiles=' + JSON.stringify(playbackFiles) + ', engineFiles=' + JSON.stringify(engineFiles) + ';\n' + worker });
    },
  }],
});
