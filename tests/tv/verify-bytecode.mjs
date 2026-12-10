import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import catalog from "../../apps/tv/.expo/library-assets.js";

const bytes = await readFile(process.argv[2]);
assert.equal(bytes.readBigUInt64LE(), 0x1f1903c103bc1fc6n, "The release bundle must contain Hermes bytecode");
assert.ok(catalog.danmaku.length, "The TV release must discover a danmaku provider");
for (const provider of catalog.danmaku) {
  const encoded = provider.bytecode(), image = Buffer.from(encoded, "base64");
  assert.equal(image.readBigUInt64LE(), bytes.readBigUInt64LE());
  assert.equal(image.readUInt32LE(8), bytes.readUInt32LE(8));
  assert.ok(bytes.includes(encoded), `Missing isolated bytecode for ${provider.manifest.id}`);
}
console.log(JSON.stringify({ bytes: bytes.length, bytecodeVersion: bytes.readUInt32LE(8),
  sha256: createHash("sha256").update(bytes).digest("hex") }));
