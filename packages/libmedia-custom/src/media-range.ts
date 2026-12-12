export function parseContentRange(header: string | null) {
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(header ?? '');
  if (!parts) return;
  const start = Number(parts[1]), end = Number(parts[2]), size = Number(parts[3]);
  if (![start, end, size].every(Number.isSafeInteger) || end < start || size <= end) return;
  return { start, end, size };
}

export async function readMediaRange(response: Response, start: number, end: number, expected?: { size: number; etag?: string | null }) {
  const range = parseContentRange(response.headers.get('Content-Range'));
  const etag = response.headers.get('ETag');
  const length = response.headers.get('Content-Length');
  if (response.status !== 206 || (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity'
    || response.headers.has('X-Stream-Window-Range') || response.headers.has('X-Stream-Keep-Tracks') || response.headers.has('X-Stream-Window-Layout')
    || !range || range.start !== start || range.end !== Math.min(end, range.size - 1)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) !== range.end - range.start + 1))
    || (expected && (range.size !== expected.size || (expected.etag !== undefined && expected.etag !== etag)))) {
    await response.body?.cancel();
    throw new Error('The media origin did not return the expected byte range');
  }
  const bytes = await boundedBody(response, range.end - range.start + 1);
  if (bytes.length !== range.end - range.start + 1) throw new Error('The media byte range was incomplete');
  return { ...range, etag, bytes };
}

export async function boundedBody(response: Response, maxBytes: number) {
  if (!response.body) throw new Error('The media response was empty');
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > maxBytes) throw new Error('The media response exceeded its byte window');
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
