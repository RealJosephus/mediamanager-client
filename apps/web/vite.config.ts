import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { rendererSource } from './viewport-renderer.mjs';
import { sitePlayerFiles, sitePlayerSource } from '../../tools/viewport-player.mjs';
// Bundle this workspace input with the config so a dev-server restart
// also picks up changes to the shell's copy of the shared player styles.
import { feedbackStyles } from '../../packages/host-core/osd/feedback.mjs';
import { attachEngine, enginePath, offlineEngineFiles } from './engine-assets.mjs';
import { videoPluginAssets } from './mask-assets.mjs';
import { publicAssets } from './public-assets.mjs';
import { depthWorkerAssets } from '../../tools/quest-depth-plugins.mjs';
import { webPrograms } from '../../tools/portable-plugin.mjs';
import { releaseInputs } from '../../tools/release/vite-inputs.mjs';

const resolve = createRequire(import.meta.url).resolve;
const pdfDist = dirname(resolve('pdfjs-dist/package.json'));
const archiveDist = dirname(resolve('libarchive.js'));
const resolveMedia = createRequire(new URL('../../packages/libmedia-custom/package.json', import.meta.url)).resolve;
const offlineWorkerFiles = new Set<string>();

async function localAssets() {
  const files = new Map([
    ...await videoPluginAssets('video-mask'),
    ...await videoPluginAssets('video-shader'),
    ['assets/noto-sans-sc-LICENSE.txt', join(dirname(resolveMedia('@fontsource/noto-sans-sc/package.json')), 'LICENSE')],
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

const programs = await webPrograms();
const depthEntries = await depthWorkerAssets();
const scripts = new Map([...programs.values()].map(({ file, code }) => [file, code]));
const index = Object.fromEntries([...programs].map(([id, program]) => {
  const pages: Record<string, string> = {};
  for (const [name, asset] of program.pageAssets) {
    scripts.set(asset.file, asset.source);
    pages[name] = asset.file;
  }
  return [id, { manifest: program.manifest, file: program.file, exports: program.exports, pages }];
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
    __MM_PROVIDER_IDS__: JSON.stringify([...programs.keys()]),
    __MM_DEPTH_PACKAGES__: depthEntries.get('spatial-depth/catalog.json')!,
    __MM_SITE_PLAYER__: JSON.stringify(sitePlayerSource), __MM_FRAME_RENDERER__: JSON.stringify(rendererSource) },
  server: {
    headers: {
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  },
  plugins: [tailwind(), ...releaseInputs(), {
    // Native WebViews can require a nonce for inline styles. Include the
    // shared transport in the app's normal, same-origin stylesheet bundle.
    name: 'player-feedback-css',
    resolveId(id) { if (id === 'virtual:player-feedback.css') return '\0' + id; },
    load(id) { if (id === '\0virtual:player-feedback.css') return feedbackStyles; },
  }, { name: 'local-player-engine', configureServer: attachEngine, configurePreviewServer: attachEngine }, {
    name: 'local-media-assets',
    async configureServer(server) {
      // These bundles are built outside Vite's normal module graph. Refresh
      // their digests and the isolated player together on a development edit.
      const inputs = ['../../packages/plugins', '../../packages/host-core/osd', ...sitePlayerFiles.map(file => 'src/' + file)]
        .map(path => join(server.config.root, path).replaceAll('\\', '/'));
      server.watcher.add(inputs);
      let restart: ReturnType<typeof setTimeout> | undefined;
      server.watcher.on('all', (event, file) => {
        const path = file.replaceAll('\\', '/');
        if (!['add', 'change', 'unlink'].includes(event) || !inputs.some(input => path === input || path.startsWith(input + '/'))) return;
        clearTimeout(restart);
        restart = setTimeout(() => { void server.restart(); }, 120);
      });
      const files = await localAssets();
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
      for (const [fileName, source] of depthEntries) this.emitFile({ type: 'asset', fileName, source });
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
      // Keep language changes available offline without evaluating unused dictionaries at startup.
      for (const entry of Object.values(bundle)) {
        if (entry.type === 'chunk' && (entry.isEntry ||
          entry.moduleIds.some(id => /[/\\]packages[/\\]i18n[/\\]src[/\\]locales[/\\]/.test(id)))) {
          include(entry.fileName);
        }
      }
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
      // Pin the renderer's entire module graph. IMSC, charset tables and
      // the tokenizer are asynchronous chunks, with names chosen by Rollup.
      const documents = new Set<string>();
      function includeRenderer(path: string) {
        if (shell.has(path) || documents.has(path)) return;
        documents.add(path);
        const entry = bundle[path];
        if (entry?.type !== 'chunk') return;
        for (const asset of entry.viteMetadata?.importedCss ?? []) documents.add(asset);
        for (const asset of entry.viteMetadata?.importedAssets ?? []) documents.add(asset);
        for (const imported of [...entry.imports, ...entry.dynamicImports]) includeRenderer(imported);
      }
      for (const entry of Object.values(bundle)) {
        if (entry.type === 'chunk' && entry.moduleIds.some(id => /[/\\]document-subtitles\.ts$/.test(id))) includeRenderer(entry.fileName);
      }
      const playbackFiles = lazy.filter(path => scripts.has(path) || offlineWorkerFiles.has(path) || documents.has(path)
        || /^assets\/(?:wa-sqlite-async|ass-overlay|bitmap-overlay|jassub|libbitsub|default|noto-sans-sc)-/.test(path));
      const engineFiles = await offlineEngineFiles();
      hash.update(worker).update(enginePath).update(JSON.stringify([playbackFiles, engineFiles]));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source:
        'const revision=' + JSON.stringify(hash.digest('hex')) + ', files=' + JSON.stringify(assets) +
        ', lazyFiles=' + JSON.stringify(lazy) + ', enginePath=' + JSON.stringify(enginePath)
        + ', playbackFiles=' + JSON.stringify(playbackFiles) + ', engineFiles=' + JSON.stringify(engineFiles) + ';\n' + worker });
    },
  }],
});
