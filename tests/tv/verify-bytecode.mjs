import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const bytes = await readFile(process.argv[2]);
assert.equal(bytes.readBigUInt64LE(), 0x1f1903c103bc1fc6n, "The release bundle must contain Hermes bytecode");
console.log(JSON.stringify({ bytes: bytes.length, bytecodeVersion: bytes.readUInt32LE(8),
  sha256: createHash("sha256").update(bytes).digest("hex") }));
