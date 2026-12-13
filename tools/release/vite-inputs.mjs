import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

function save(dir, record) {
  mkdirSync(dir, { recursive: true });
  const data = JSON.stringify(record);
  writeFileSync(resolve(dir, createHash('sha256').update(data).digest('hex') + '.json'), data);
}

// Standalone provider builds share a virtual chunk name. Preserve the final web
// filename and byte hash separately so an ID can be traced to the executable.
export function recordWebProgram({ manifest, file, code, pageAssets }) {
  const dir = process.env.MM_RELEASE_MODULES;
  if (dir) save(dir, { provider: manifest.id, chunk: file, inputs: [],
    pagePrograms: Object.fromEntries([...pageAssets].filter(([, asset]) => asset.input).map(([name, asset]) =>
      [name, { input: asset.input, output: createHash('sha256').update(asset.source).digest('hex') }])),
    workerProgram: createHash('sha256').update(code).digest('hex') });
}

// Workers have their own Vite graph. Record chunk membership before the parent
// build renames or inlines them. Keep these records outside the shipped UI.
export function releaseInputs(provider = undefined) {
  const dir = process.env.MM_RELEASE_MODULES;
  if (!dir) return [];
  return [{
    name: 'release-build-inputs',
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        const inputs = [];
        for (const id of Object.keys(chunk.modules).sort()) {
          const file = id.replace(/^\0+/, '').split('?')[0];
          let path;
          try { path = realpathSync(file); } catch { continue; }
          const rel = relative(root, path).split(sep).join('/');
          if (rel.startsWith('../')) continue;
          inputs.push({ file: rel, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
        }
        save(dir, { chunk: chunk.fileName, provider, inputs });
      }
    },
  }];
}
