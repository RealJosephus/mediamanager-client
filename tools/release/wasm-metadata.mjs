import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const root = process.argv[2], records = {};
for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.wasm')) continue;
  const file = join(entry.parentPath, entry.name);
  const bytes = await readFile(file), module = await WebAssembly.compile(bytes);
  const sections = {};
  for (const name of ['target_features', 'producers', 'build_info']) {
    const data = WebAssembly.Module.customSections(module, name);
    if (!data.length) continue;
    sections[name] = data.map(section => {
      const buffer = Buffer.from(section);
      if (name === 'build_info') return JSON.parse(buffer.toString('utf8'));
      let at = 0;
      function number() {
        let value = 0;
        for (let shift = 0; shift <= 28 && at < buffer.length; shift += 7) {
          const b = buffer[at++];
          value += (b & 127) * 2 ** shift;
          if (b < 128) return value;
        }
        throw Error('Invalid unsigned LEB128 in ' + file);
      }
      function string() {
        const size = number(), start = at;
        at += size;
        if (at > buffer.length) throw Error('Truncated custom section in ' + file);
        return buffer.toString('utf8', start, at);
      }
      const rows = Array.from({ length: number() }, () => {
        if (name === 'target_features') return { prefix: String.fromCharCode(buffer[at++]), feature: string() };
        return { field: string(), values: Array.from({ length: number() }, () => ({ name: string(), version: string() })) };
      });
      if (at !== buffer.length) throw Error('Unparsed custom section in ' + file);
      return rows;
    });
  }
  records[relative(root, file).split(sep).join('/')] = {
    sha256: createHash('sha256').update(bytes).digest('hex'), sections,
    imports: WebAssembly.Module.imports(module), exports: WebAssembly.Module.exports(module),
  };
}
console.log(JSON.stringify(records));
