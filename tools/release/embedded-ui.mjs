// Match Tauri's include_bytes! inputs to the linked app, including Brotli compression.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const [dist, ...assetDirs] = process.argv.slice(2);
const host = readFileSync(0);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const files = [];
for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = join(entry.parentPath, entry.name);
  files.push({ path: relative(dist, file).split(sep).join('/'), sha256: sha(await readFile(file)) });
}
let matched, closest = files.map(file => file.path);
for (const dir of assetDirs) {
  const hashes = new Map(), html = [];
  for (const name of await readdir(dir)) {
    const encoded = await readFile(join(dir, name));
    const offset = host.indexOf(encoded);
    if (offset < 0) continue;
    const identity = { encoding: 'identity', offset, bytes: encoded.length, sha256: sha(encoded), decodedSha256: sha(encoded) };
    hashes.set(identity.decodedSha256, identity);
    let htmlAsset = identity;
    try {
      const decoded = brotliDecompressSync(encoded);
      const item = { ...identity, encoding: 'br', decodedSha256: sha(decoded) };
      hashes.set(item.decodedSha256, item);
      htmlAsset = item;
    } catch { /* Optional Tauri compression. */ }
    if (extname(name) === '.html') html.push(htmlAsset);
  }
  const result = {};
  for (const file of files) {
    const item = hashes.get(file.sha256)
      // Tauri rewrites the shell to install its CSP before compression.
      ?? (file.path === 'index.html' && html.length === 1 ? html[0] : undefined);
    if (item && host.includes(Buffer.from('/' + file.path))) result[file.path] = item;
  }
  if (files.length && Object.keys(result).length === files.length) {
    matched = result;
    break;
  }
  const missing = files.filter(({ path }) => !Object.hasOwn(result, path)).map(({ path }) => path);
  if (missing.length < closest.length) closest = missing;
}
if (!matched) throw new Error(`Missing ${closest.length}/${files.length} frontend assets in the final Tauri executable: `
  + closest.slice(0, 20).join(', '));
process.stdout.write(JSON.stringify(matched));
