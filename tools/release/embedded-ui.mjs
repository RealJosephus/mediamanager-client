// Match Tauri's include_bytes! inputs to the linked app, including Brotli compression.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { glob, readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const [dist, crate, ...targetDirs] = process.argv.slice(2);
const host = readFileSync(0);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const files = [];
for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = join(entry.parentPath, entry.name);
  files.push({ path: relative(dist, file).split(sep).join('/'), sha256: sha(await readFile(file)) });
}
let matched;
search: for (const target of new Set(targetDirs.map(p => resolve(p)))) {
  for await (const dir of glob('**/build/' + crate + '-*/out/tauri-codegen-assets', { cwd: target })) {
    const hashes = new Map(), html = [];
    for (const name of await readdir(join(target, dir))) {
      const encoded = await readFile(join(target, dir, name));
      const offset = host.indexOf(encoded);
      if (offset < 0) continue;
      let raw = encoded, encoding = 'identity';
      try { raw = brotliDecompressSync(encoded); encoding = 'br'; } catch { /* Optional Tauri compression. */ }
      const item = { encoding, offset, bytes: encoded.length, sha256: sha(encoded), decodedSha256: sha(raw) };
      hashes.set(item.decodedSha256, item);
      if (extname(name) === '.html') html.push(item);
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
      break search;
    }
  }
}
if (!matched) throw new Error('Final Tauri executable does not contain every frontend asset from a single Cargo build');
process.stdout.write(JSON.stringify(matched));
