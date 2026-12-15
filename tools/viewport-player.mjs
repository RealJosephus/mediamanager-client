import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { releaseInputs } from './release/vite-inputs.mjs';

// The subview has no module loader. Build the core once, independently of
// which source plugins are installed. No host capabilities enter this bundle.
const [player] = await build({
  configFile: false, publicDir: false, envFile: false, logLevel: 'error',
  plugins: releaseInputs(),
  build: { write: false, target: 'es2020', minify: true, rolldownOptions: { platform: 'neutral' }, lib: {
    entry: fileURLToPath(new URL('../packages/host-core/osd/site-player.mjs', import.meta.url)),
    name: 'CorePlayer', formats: ['iife'], fileName: () => 'core-player.js',
  } },
});
const chunk = player.output[0];
if (chunk?.type !== 'chunk' || player.output.length !== 1 || chunk.imports.length || chunk.dynamicImports.length ||
    !chunk.exports.includes('installPlayer') || Object.keys(chunk.modules).some(id =>
      id !== 'rolldown:runtime' && !/[/\\]host-core[/\\]osd[/\\][\w-]+\.mjs$/.test(id))) {
  throw Error('Expected a standalone core player');
}
export const sitePlayerSource = '((pluginLocale, pluginPlayerMessages) => {\n' + chunk.code + '\nreturn CorePlayer;\n})';
