import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { releaseInputs } from './release/vite-inputs.mjs';

// The subview has no module loader. Build the core once, independently of
// which source plugins are installed. No host capabilities enter this bundle.
const [player] = await build({
  configFile: false, publicDir: false, envFile: false, logLevel: 'error',
  plugins: releaseInputs(), define: { 'process.env.NODE_ENV': '"production"' },
  // The host can run Vite in development. Its isolated player always links
  // production React, which does not provide the development JSX runtime.
  oxc: { jsx: { development: false } },
  build: { write: false, target: 'es2022', minify: true, rolldownOptions: { platform: 'browser' }, lib: {
    entry: fileURLToPath(new URL('../apps/web/src/viewport-player.tsx', import.meta.url)),
    name: 'CorePlayer', formats: ['iife'], fileName: () => 'core-player.js',
  } },
});
const chunk = player.output[0];
if (chunk?.type !== 'chunk' || player.output.length !== 1 || chunk.imports.length || chunk.dynamicImports.length ||
    !chunk.exports.includes('installPlayer')) {
  throw Error('Expected a standalone core player');
}
// Restrict both the adapter and the shared React component. No network,
// storage, platform bridge, application bootstrap or service plugin code.
for (const name of Object.keys(chunk.modules)) {
  const id = name.replaceAll('\\', '/');
  if (id === 'rolldown:runtime' || id === '\0rolldown/runtime.js' || /\/node_modules\/(react|react-dom|scheduler)\//.test(id) ||
      /\/host-core\/osd\/[\w-]+\.mjs$/.test(id) ||
      /\/app-state\/src\/(?:(playback-levels|back-stack|timeline)\.ts|player-controls\.tsx)$/.test(id) ||
      /\/libmedia-custom\/src\/chapters\.ts$/.test(id) ||
      /\/apps\/web\/src\/(viewport-player|playback-info|setting-switch|core-player|osd-icon|player-rate|transport-gestures|timeline-scrubber|played-frames)\.tsx?$/.test(id)) continue;
  throw Error('Unexpected dependency in the isolated player: ' + id);
}
export const sitePlayerSource = '((pluginLocale, pluginPlayerMessages, pluginNativeVideo) => {\n' + chunk.code + '\nreturn CorePlayer;\n})';
