import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugins = fileURLToPath(new URL('../../packages/plugins/', import.meta.url));
const portable = new Set([
  '.js', '.mjs', '.json', '.css',
  '.tflite', '.onnx', '.ncnn', '.param', '.bin',
  '.glsl', '.wgsl', '.vert', '.frag', '.comp',
]);
const notice = /^(?:licen[cs]e|copying|notice)(?:[-.][\w-]+)?(?:\.(?:txt|md))?$/i;

test('plugin packages contain portable scripts, declarations, model assets, shaders and notices', async () => {
  const entries = await readdir(plugins, { recursive: true, withFileTypes: true });
  const invalid = entries.filter(entry => {
    if (entry.isDirectory()) return false;
    const ext = extname(entry.name).toLowerCase();
    const license = (!ext || ext === '.txt' || ext === '.md') && notice.test(entry.name);
    return !entry.isFile() || !(license || portable.has(ext));
  }).map(entry => relative(plugins, join(entry.parentPath, entry.name)));
  assert.deepEqual(invalid, []);
});
