import { glob, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';

/** Package declared models and shaders with their inventory and redistribution notices. */
export async function videoPluginAssets(slot) {
  const root = fileURLToPath(new URL('../../packages/plugins/', import.meta.url));
  const files = new Map();
  for await (const path of glob('*/manifest.json', { cwd: root })) {
    const id = dirname(path);
    const raw = JSON.parse(await readFile(join(root, path), 'utf8'));
    if (raw.slot !== slot) continue;
    const checked = validatePluginManifest(raw);
    if (!checked.valid || checked.manifest.id !== id) throw new Error('Invalid GPU plugin manifest in ' + id);
    const directory = join(root, id);
    const notices = (await readdir(directory)).filter(name => /^(?:licen[cs]e|notice|copying)(?:[.-]|$)/i.test(name));
    for (const asset of [...(checked.manifest.assets ?? []), ...notices]) {
      files.set('plugins/' + id + '/' + asset, join(directory, asset));
    }
  }
  return files;
}
