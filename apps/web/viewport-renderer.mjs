import { fileURLToPath } from 'node:url';
import { build } from 'vite';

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
export const rendererSource = '(() => {\n' + frameCode.code + '\nreturn FrameRenderer();\n})()';
