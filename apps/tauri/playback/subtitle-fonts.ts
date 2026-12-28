import type { SourceSubtitleFont } from '../../../packages/plugin-sdk/src/index.ts';

export type FontCommand =
  | { action: 'fontChunk'; index: number; offset: number; data: string; complete: boolean }
  | { action: 'applyFonts' | 'discardFonts' };

type FontInput = {
  list(): Promise<readonly SourceSubtitleFont[]>;
  read(url: string, signal: AbortSignal): Promise<Response>;
  send(command: FontCommand): Promise<number>;
  encode(bytes: Uint8Array): string;
  originalFile: boolean;
};

const limit = 64 * 1024 * 1024;
const block = 96 * 1024;

/** Some source plugins cannot cancel an outstanding directory lookup. Stop
 * waiting for it at the same deadline as the individual resources. */
async function descriptors(input: FontInput, signal: AbortSignal) {
  let stop: () => void;
  const cancelled = new Promise<readonly SourceSubtitleFont[]>(resolve => { stop = () => resolve([]); });
  signal.addEventListener('abort', stop!, { once: true });
  try { return await Promise.race([input.list(), cancelled]); }
  finally { signal.removeEventListener('abort', stop!); }
}

/** Source grants stay with the HTTP transport. Only bounded byte chunks cross
 * the playback bridge. Publish the entire set in one subtitle reconfiguration. */
export async function loadNativeFonts(owner: AbortSignal, input: FontInput) {
  if (owner.aborted) return;
  const signal = AbortSignal.any([owner, AbortSignal.timeout(10000)]);
  const seen = new Set<string>();
  const buffer = new Uint8Array(block);
  let remaining = limit, requests = 0, staged = false, ready = false;

  async function transfer(entry: SourceSubtitleFont, index: number) {
    const response = await input.read(entry.url, signal);
    const length = response.headers.get('Content-Length');
    const encoding = response.headers.get('Content-Encoding');
    const identity = !encoding || encoding.toLowerCase() === 'identity';
    const expected = entry.size ?? (length !== null && identity ? Number(length) : undefined);
    if (!response.body || response.status !== 200 || response.redirected || response.headers.has('Content-Range')
        || length !== null && (!/^\d+$/.test(length) || identity && Number(length) !== expected)
        || expected !== undefined && (!Number.isSafeInteger(expected) || expected <= 0 || expected > remaining)) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    let offset = 0, filled = 0, ended = false;
    async function write(complete: boolean) {
      if (signal.aborted) throw Error('Cancelled');
      staged = true;
      await input.send({ action: 'fontChunk', index, offset, complete, data: input.encode(buffer.subarray(0, filled)) });
      offset += filled;
      filled = 0;
    }
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          if (offset + filled > 0 && (expected === undefined || offset + filled === expected)) {
            await write(true);
            ready = true;
          }
          return;
        }
        remaining -= value.byteLength;
        if (remaining < 0 || expected !== undefined && offset + filled + value.byteLength > expected) return;
        for (let at = 0; at < value.length;) {
          if (filled === block) await write(false);
          const count = Math.min(value.length - at, block - filled);
          buffer.set(value.subarray(at, at + count), filled);
          filled += count;
          at += count;
        }
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!ended) cancel();
      reader.releaseLock();
    }
  }

  try {
    const entries = await descriptors(input, signal);
    const original = input.originalFile ? [] : entries.filter(entry => entry.attachment);
    for (const entry of [...original, ...entries.filter(entry => !entry.attachment)]) {
      if (signal.aborted || requests === 64 || remaining <= 0) break;
      if (seen.has(entry.url) || !/^https?:\/\//i.test(entry.url) || !entry.attachment && !entry.size
          || entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > remaining)) continue;
      seen.add(entry.url);
      try { await transfer(entry, requests++); }
      catch { /* Optional fonts fail independently of each other and the video. */ }
    }
    if (ready && !owner.aborted) {
      await input.send({ action: 'applyFonts' });
      staged = false;
    }
  } catch { /* A revoked list or a replaced player leaves the original renderer intact. */ }
  finally {
    if (staged) await input.send({ action: 'discardFonts' }).catch(() => {});
  }
}
