import { cp, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { releaseInputs } from '../../../../tools/release/vite-inputs.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2]);
const web = createRequire(new URL('../../../web/package.json', import.meta.url));
await build({ configFile: false, plugins: releaseInputs(), root, base: './', build: { outDir, emptyOutDir: false, target: 'chrome105',
  license: { fileName: 'THIRD-PARTY-NOTICES.md' } } });
const pdf = dirname(web.resolve('pdfjs-dist/package.json')), archive = dirname(web.resolve('libarchive.js'));
const readers = join(outDir, 'readers');
await mkdir(join(readers, 'pdf'), { recursive: true });
await mkdir(join(readers, 'archive'), { recursive: true });
await Promise.all([
  ...['cmaps', 'iccs', 'standard_fonts', 'wasm', 'LICENSE'].map(name => cp(join(pdf, name), join(readers, 'pdf', name), { recursive: true })),
  cp(join(pdf, 'legacy/build/pdf.worker.mjs'), join(readers, 'pdf/pdf.worker.mjs')),
  ...['worker-bundle.js', 'libarchive.wasm'].map(name => cp(join(archive, name), join(readers, 'archive', name))),
  cp(join(archive, '../LICENSE'), join(readers, 'archive/LICENSE')),
]);
