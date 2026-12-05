import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { attachEngine, enginePath } from './engine-assets.mjs';

const publicAssets = ['manifest.webmanifest', 'app-icon.svg', 'app-icon-180.png', 'app-icon-192.png', 'app-icon-512.png'];
export default defineConfig({
  base: './',
  define: { __MM_ENGINE_PATH__: JSON.stringify(enginePath) },
  server: { headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } },
  plugins: [tailwind(), { name: 'local-player-engine', configureServer: attachEngine, configurePreviewServer: attachEngine }, {
    name: 'offline-player-shell',
    enforce: 'post',
    async generateBundle(_, bundle) {
      this.emitFile({ type: 'asset', fileName: 'LICENSE', source: await readFile(new URL('../../LICENSE', import.meta.url)) });
      const shell = Object.values(bundle).filter(entry => entry.type !== 'chunk' || entry.name !== 'native-player');
      const assets = [...new Set(['index.html', ...shell.map(entry => entry.fileName), ...publicAssets])].sort();
      const hash = createHash('sha256');
      for (const path of assets) {
        const entry = bundle[path];
        hash.update(path);
        if (entry) hash.update(entry.type === 'chunk' ? entry.code : entry.source);
        else hash.update(await readFile(new URL('./public/' + path, import.meta.url)));
      }
      const worker = await readFile(new URL('./src/offline-worker.js', import.meta.url), 'utf8');
      hash.update(worker).update(enginePath);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source:
        'const revision=' + JSON.stringify(hash.digest('hex')) + ', files=' + JSON.stringify(assets) +
        ', enginePath=' + JSON.stringify(enginePath) + ';\n' + worker });
    },
  }],
});
