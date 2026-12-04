import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BinaryReader, BinaryReaderState, ExternalKind, SectionCode,
  type IImportEntry, type IMemoryType, type ISectionInformation,
} from 'wasmparser';

const decoderExports = [
  'decoder_open', 'decoder_decode', 'decoder_receive', 'decoder_flush', 'decoder_close',
];

export async function inspectModule(bytes: Uint8Array<ArrayBuffer>, memory64: boolean, exports: readonly string[]) {
  const module = await WebAssembly.compile(bytes);
  const functions = WebAssembly.Module.exports(module)
    .filter(entry => entry.kind === 'function').map(entry => entry.name);
  for (const name of exports) {
    if (!functions.includes(name)) throw new Error(`Missing WASM entry point: ${name}`);
  }

  const reader = new BinaryReader();
  reader.setData(bytes.buffer, bytes.byteOffset, bytes.byteOffset + bytes.byteLength, true);
  let memory: IMemoryType | undefined;
  while (reader.read()) {
    switch (reader.state) {
      case BinaryReaderState.ERROR:
        throw reader.error;
      case BinaryReaderState.BEGIN_SECTION: {
        const { id } = reader.result as ISectionInformation;
        if (id !== SectionCode.Import && id !== SectionCode.Memory) reader.skipSection();
        break;
      }
      case BinaryReaderState.MEMORY_SECTION_ENTRY:
        throw new Error('Module defines private memory');
      case BinaryReaderState.IMPORT_SECTION_ENTRY: {
        const entry = reader.result as IImportEntry;
        if (entry.kind !== ExternalKind.Memory) break;
        const decode = new TextDecoder();
        if (memory || decode.decode(entry.module) !== 'env' || decode.decode(entry.field) !== 'memory') {
          throw new Error('Expected exactly one env.memory import');
        }
        memory = entry.type as IMemoryType;
        break;
      }
    }
  }
  if (!memory || memory.shared || Boolean(memory.is64) !== memory64 ||
      memory.limits.maximum === undefined || memory.pageSizeLog2 !== undefined) {
    throw new Error(`Expected bounded unshared wasm${memory64 ? 64 : 32} memory`);
  }
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    memory: { flags: memory64 ? 5 : 1, initialPages: memory.limits.initial, maximumPages: memory.limits.maximum },
  };
}

export async function inspectPack(directory: string, families: readonly string[], suffixes: readonly string[], exports: readonly string[]) {
  const expected = families.flatMap(family => suffixes
    .map(suffix => `${family}${suffix}.wasm`)).sort();
  const actual = (await readdir(directory)).filter(name => name.endsWith('.wasm')).sort();
  const missing = expected.filter(file => !actual.includes(file));
  const extra = actual.filter(file => !expected.includes(file));
  if (missing.length || extra.length) {
    throw new Error(`WASM inventory mismatch. Missing [${missing}]. Unexpected [${extra}].`);
  }
  const artifacts = [];
  for (const file of actual) {
    try {
      const bytes = await readFile(join(directory, file));
      artifacts.push({ file, ...await inspectModule(bytes, file.endsWith('-64.wasm'), exports) });
    } catch (cause) {
      throw new Error(`Invalid module: ${file}`, { cause });
    }
  }
  return artifacts;
}

export { decoderExports };
