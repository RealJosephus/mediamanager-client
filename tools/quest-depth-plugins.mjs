import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validatePluginManifest } from '../packages/plugin-sdk/src/index.ts';

const standardPackages = fileURLToPath(new URL('../packages/plugins', import.meta.url));

/** One inventory for the worker and APK. Never evaluate an entry while packaging. */
export async function depthPackages(root = standardPackages) {
  const packages = [];
  const directories = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort();
  for (const id of directories) {
    const directory = await realpath(join(root, id));
    async function ownedFile(name) {
      const path = await realpath(resolve(directory, name));
      const inside = relative(directory, path);
      if (!inside || isAbsolute(inside) || inside.startsWith('..' + sep) || inside === '..'
        || path !== resolve(directory, name) || !(await stat(path)).isFile()) throw Error('Invalid plugin file: ' + name);
      return path;
    }
    const path = await ownedFile('manifest.json');
    const raw = JSON.parse(await readFile(path, 'utf8'));
    if (raw.slot !== 'spatial-depth') continue;
    const checked = validatePluginManifest(raw);
    if (!checked.valid || checked.manifest.id !== id) throw Error('Invalid spatial depth package: ' + id);
    const manifest = checked.manifest;
    const files = new Map([['manifest.json', path]]);
    for (const name of [manifest.entry, ...(manifest.assets ?? [])]) files.set(name, await ownedFile(name));
    packages.push({ manifest, files });
  }
  return packages;
}

export async function stageDepthPackages(root, assets) {
  const packages = await depthPackages(root);
  const assetRoot = resolve(assets);
  await mkdir(assetRoot, { recursive: true });
  const destination = join(assetRoot, 'spatial-depth');
  const staging = await mkdtemp(join(dirname(assetRoot), '.depth-packages-'));
  const next = join(staging, 'next'), previous = join(staging, 'previous');
  let parked = false;
  try {
    await mkdir(next);
    for (const { manifest, files } of packages) {
      for (const [name, path] of files) {
        const target = join(next, manifest.id, name);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(path, target);
      }
    }
    await writeFile(join(next, 'catalog.json'), JSON.stringify(packages.map(p => p.manifest)));
    try { await rename(destination, previous); parked = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rename(next, destination);
    parked = false;
  } finally {
    if (parked) await rename(previous, destination);
    // Both the staged copy and any retired package tree are inside this mkdtemp directory.
    await rm(staging, { recursive: true, force: true });
  }
}

/** The WebView worker needs only the catalog and portable entry scripts. */
export async function depthWorkerAssets() {
  const { standaloneDescriptor } = await import('./portable-plugin.mjs');
  const packages = await depthPackages();
  const assets = new Map([['spatial-depth/catalog.json', JSON.stringify(packages.map(p => p.manifest))]]);
  for (const { manifest, files } of packages) {
    assets.set('spatial-depth/' + manifest.id + '/' + manifest.entry,
      await standaloneDescriptor(files.get('manifest.json'), files.get(manifest.entry)));
  }
  return assets;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await stageDepthPackages(standardPackages, process.argv[2]);
}
