import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { glob, readFile } from "node:fs/promises";
import catalog from "../../apps/tv/.expo/library-assets.js";

const bytes = await readFile(process.argv[2]);
assert.equal(bytes.readBigUInt64LE(), 0x1f1903c103bc1fc6n, "The release bundle must contain Hermes bytecode");
assert.ok(catalog.danmaku.length, "The TV release must discover a danmaku provider");
const catalogs = { source: catalog.sources, "video-shader": catalog.shaders, "playback-filter": catalog.playbackFilters,
  danmaku: catalog.danmaku, "video-mask": catalog.masks };
const installed = new Map(Object.keys(catalogs).map(slot => [slot, []]));
const bundleModule = await readFile(new URL("../../apps/tv/.expo/library-assets.js", import.meta.url), "utf8");
for await (const name of glob("*/manifest.json", { cwd: new URL("../../packages/plugins/", import.meta.url) })) {
  const relative = name.replaceAll("\\", "/");
  const manifest = JSON.parse(await readFile(new URL("../../packages/plugins/" + relative, import.meta.url)));
  if (!installed.has(manifest.slot)) continue;
  installed.get(manifest.slot).push(manifest.id);
  const provider = catalogs[manifest.slot].find(p => p.manifest.id === manifest.id);
  assert.deepEqual(provider?.manifest, manifest);
  const literal = JSON.stringify(provider.manifest);
  assert.ok(bytes.includes(Buffer.from(literal, /^[\x00-\x7f]*$/.test(literal) ? 'ascii' : 'utf16le')),
    'Missing packaged TV manifest for ' + manifest.id);
  const compiled = await readFile(new URL("../../apps/tv/.expo/danmaku/" + manifest.id + ".hbc", import.meta.url));
  assert.equal(provider.bytecode(), compiled.toString("base64"), "Mismatched TV provider " + manifest.id);
  assert.ok(!bundleModule.includes("/" + relative.replace(/manifest\.json$/, manifest.entry) + '"'), "Plugin entry in the app VM: " + manifest.id);
}
for (const [slot, entries] of Object.entries(catalogs)) {
  assert.deepEqual(entries.map(p => p.manifest.id).sort(), installed.get(slot).sort());
}
for (const provider of Object.values(catalogs).flat()) {
  assert.equal(provider.loadModule, undefined);
  const encoded = provider.bytecode(), image = Buffer.from(encoded, "base64");
  assert.equal(image.readBigUInt64LE(), bytes.readBigUInt64LE());
  assert.equal(image.readUInt32LE(8), bytes.readUInt32LE(8));
  assert.ok(bytes.includes(encoded), `Missing isolated bytecode for ${provider.manifest.id}`);
}
console.log(JSON.stringify({ bytes: bytes.length, bytecodeVersion: bytes.readUInt32LE(8),
  sha256: createHash("sha256").update(bytes).digest("hex") }));
