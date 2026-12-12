import { sha256 } from '@noble/hashes/sha2.js';

// LAN HTTP workers cannot use SubtleCrypto. Keep the bytes inside the worker
// that holds the input, including when hashing a provider's private cache key.
export async function workerDigest(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (globalThis.crypto?.subtle) return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return sha256(bytes);
}
