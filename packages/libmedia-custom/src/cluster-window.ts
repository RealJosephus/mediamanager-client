import { CLUSTER_ID, matroskaElementHeader, parseMatroskaCues, parseMatroskaHeaderIndex } from './matroska-cues.ts';

const readAheadBytes = 256 * 1024;
const zeros = new Uint8Array(64 * 1024);
const maxClusterBytes = 8 * 1024 * 1024;
const clusterHeaderProbe = 12;
const ioEnd = -(1 << 20);
const ioInvalidOperation = ioEnd + 2;
const ioNetworkError = ioEnd + 3;
const ioAbort = ioEnd + 4;

export interface MatroskaWindowEndpoint {
  endpoint: string;
  expiresAtMs?: number;
  fallbackEndpoint?: string;
  windowParameter: string;
  tracksParameter: string;
}

export interface SeekableMatroskaInput {
  readonly ext: string;
  readonly flags: number;
  readonly minBuffer: number;
  open(): Promise<number>;
  read(buffer: { length: number; set(bytes: Uint8Array, offset?: number): void }): Promise<number>;
  seek(position: bigint): Promise<number>;
  size(): Promise<bigint>;
  stop(): Promise<void>;
}

interface ByteWindow {
  start: number;
  end: number;
  bytes: Uint8Array;
  voidHeader?: Uint8Array;
}

function mediaUrl(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid Matroska address');
  return url;
}

function parseContentRange(header: string | null) {
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(header ?? '');
  if (!parts) return;
  const start = Number(parts[1]), end = Number(parts[2]), size = Number(parts[3]);
  if (![start, end, size].every(Number.isSafeInteger) || end < start || size <= end) return;
  return { start, end, size };
}

export async function readMatroskaRange(response: Response, start: number, end: number, expected?: { size: number; etag?: string | null }) {
  const range = parseContentRange(response.headers.get('Content-Range'));
  const etag = response.headers.get('ETag');
  const length = response.headers.get('Content-Length');
  if (response.status !== 206 || (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity'
    || response.headers.has('X-Stream-Window-Range') || response.headers.has('X-Stream-Keep-Tracks')
    || !range || range.start !== start || range.end !== Math.min(end, range.size - 1)
    || (length !== null && (!/^\d+$/.test(length) || Number(length) !== range.end - range.start + 1))
    || (expected && (range.size !== expected.size || (expected.etag !== undefined && expected.etag !== etag)))) {
    await response.body?.cancel();
    throw new Error('The Matroska origin did not return the expected byte range');
  }
  const bytes = await boundedBody(response, range.end - range.start + 1);
  if (bytes.length !== range.end - range.start + 1) throw new Error('The Matroska byte range was incomplete');
  return { ...range, etag, bytes };
}

function ebmlVoid(length: number) {
  for (let width = 1; width <= 5 && width + 1 <= length; width++) {
    let payload = length - width - 1;
    if (payload >= 2 ** (7 * width) - 1) continue;
    const header = new Uint8Array(width + 1);
    header[0] = 0xec;
    for (let index = width; index > 0; index--) {
      header[index] = payload % 256;
      payload = Math.floor(payload / 256);
    }
    header[1]! |= 1 << (8 - width);
    return header;
  }
}

function floorIndex(values: readonly number[], position: number) {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle]! <= position) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export async function openMatroskaWindows({ descriptor, audioIndices, selectedAudioIndex, signal, fetcher = fetch, originalUrl, renew }: {
  descriptor: MatroskaWindowEndpoint;
  audioIndices: readonly number[];
  selectedAudioIndex?: number;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  originalUrl?: string;
  renew?: () => Promise<MatroskaWindowEndpoint | undefined>;
}) {
  if (selectedAudioIndex === undefined || audioIndices.length < 2) return;
  const targetAudio = audioIndices.indexOf(selectedAudioIndex);
  if (targetAudio < 0) return;
  const delegated = descriptor.expiresAtMs !== undefined;
  if (delegated && !renew) return;
  const initialUrl = mediaUrl(descriptor.endpoint);
  const fallbackUrl = !delegated && descriptor.fallbackEndpoint ? mediaUrl(descriptor.fallbackEndpoint) : undefined;
  let activeUrl = initialUrl;
  const original = delegated && originalUrl ? mediaUrl(originalUrl) : undefined;
  let renewal: Promise<MatroskaWindowEndpoint | undefined> | undefined;
  let strippedBytes = 0, retainedBytes = 0, deliveryMode: string | undefined, fallbackReason: string | undefined;
  async function endpoint() {
    signal.throwIfAborted();
    if (!delegated) return activeUrl;
    if (fallbackReason) throw Error('Window ticket unavailable');
    renewal ??= Promise.resolve(renew?.()).finally(() => { renewal = undefined; });
    const next = await renewal;
    signal.throwIfAborted();
    if (!next?.expiresAtMs || next.expiresAtMs <= Date.now() || fallbackReason) throw Error('Window ticket expired');
    const address = mediaUrl(next.endpoint);
    if (address.origin !== initialUrl.origin || address.pathname !== initialUrl.pathname) throw Error('Window endpoint changed');
    return address;
  }
  function useOriginal() {
    signal.throwIfAborted();
    fallbackReason = 'External proxy unavailable during a range read';
    deliveryMode = 'server';
  }
  function useServer(url: URL) {
    signal.throwIfAborted();
    activeUrl = url;
    fallbackReason = 'Preferred stream route unavailable during a range read';
    deliveryMode = 'server';
  }
  const sizeProbe = 64 * 1024;
  function fetchMedia(url: URL, init: RequestInit) {
    return fetcher(url, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      ...(delegated ? { redirect: 'error' } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000), ...(init.signal ? [init.signal] : [])]) });
  }
  async function raw(start: number, end: number, expected?: { size: number; etag: string | null }) {
    const headers = new Headers({ Range: 'bytes=' + start + '-' + end });
    if (expected?.etag && !expected.etag.startsWith('W/')) headers.set('If-Range', expected.etag);
    async function read(url: URL) {
      const response = await fetchMedia(url, { headers });
      const result = await readMatroskaRange(response, start, end, expected);
      retainedBytes += result.bytes.length;
      return result;
    }
    if (fallbackReason && original) return read(original);
    let address: URL | undefined;
    try {
      address = await endpoint();
      const result = await read(address);
      if (delegated && !fallbackReason) deliveryMode = 'client-proxy';
      return result;
    } catch (error) {
      if (fallbackUrl && address !== fallbackUrl) {
        useServer(fallbackUrl);
        return read(fallbackUrl);
      }
      if (!original || !expected) throw error;
      useOriginal();
      return read(original);
    }
  }
  const prefix = await raw(0, sizeProbe - 1);
  let header = parseMatroskaHeaderIndex(prefix.bytes);
  if (!header?.tracks && prefix.size > sizeProbe) {
    const extended = await raw(sizeProbe, Math.min(4 * readAheadBytes, prefix.size) - 1, prefix);
    const bytes = new Uint8Array(prefix.bytes.length + extended.bytes.length);
    bytes.set(prefix.bytes); bytes.set(extended.bytes, prefix.bytes.length);
    header = parseMatroskaHeaderIndex(bytes);
  }
  if (!header?.tracks?.length || header.cuesOffset === undefined) return;
  const tracks = header.tracks;
  const audio = tracks.filter(track => track.type === 2);
  if (audio.length !== audioIndices.length || tracks.some(track => track.number > 255)
    || new Set(tracks.map(track => track.number)).size !== tracks.length) return;
  const keep = tracks.filter(track => track.type !== 2 || track.number === audio[targetAudio]?.number).map(track => track.number);
  if (keep.length === tracks.length || !tracks.some(track => track.type === 1)) return;
  let cues = header.cuesInline;
  if (!cues) {
    const start = header.cuesOffset;
    if (start + clusterHeaderProbe > prefix.size) return;
    const probe = await raw(start, start + clusterHeaderProbe - 1, prefix);
    const element = matroskaElementHeader(probe.bytes);
    if (!element || element.id !== 0x1c53bb6b || !(element.payloadLength > 0 && element.payloadLength <= maxClusterBytes)) return;
    const payload = start + element.headerLength;
    if (payload + element.payloadLength > prefix.size) return;
    cues = (await raw(payload, payload + element.payloadLength - 1, prefix)).bytes;
  }
  const entries = parseMatroskaCues(cues, header.segmentDataOffset, header.timestampScaleNs);
  if (!entries.length) return;
  const subtitleTracks = new Set(tracks.filter(track => track.type === 17).map(track => track.number));
  // An indexed subtitle must remain at its original relative byte offset after seeking.
  const unmodified = new Set(entries.filter(cue => subtitleTracks.has(cue.trackNumber) && cue.relativePosition !== undefined).map(cue => cue.clusterOffset));
  const clusters = [...new Set(entries.map(cue => cue.clusterOffset).concat(header.firstCluster ?? []))]
    .filter(offset => offset >= header.segmentDataOffset && offset < prefix.size).sort((a, b) => a - b);
  if (!clusters.length || clusters.every(cluster => unmodified.has(cluster))) return;
  const cache = new Map<number, Promise<ByteWindow | null>>();

  async function compactCluster(start: number, limit: number): Promise<ByteWindow | null> {
    if (delegated && fallbackReason || unmodified.has(start) || limit - start <= clusterHeaderProbe) return null;
    const probe = await raw(start, start + clusterHeaderProbe - 1, prefix);
    const header = matroskaElementHeader(probe.bytes);
    if (!header || header.id !== CLUSTER_ID || !Number.isFinite(header.payloadLength)) return null;
    const length = header.headerLength + header.payloadLength, end = start + length;
    if (end > limit || length > maxClusterBytes) return null;
    for (const candidate of new Set([activeUrl, fallbackUrl])) {
      if (!candidate || delegated && fallbackReason) continue;
      try {
        const url = new URL(candidate === initialUrl ? await endpoint() : candidate);
        url.searchParams.set(descriptor.windowParameter, start + '-' + (end - 1));
        url.searchParams.set(descriptor.tracksParameter, keep.join(','));
        const headers = prefix.etag && !prefix.etag.startsWith('W/') ? { 'If-Range': prefix.etag } : undefined;
        const response = await fetchMedia(url, { headers });
        const original = parseContentRange(response.headers.get('X-Stream-Window-Range'));
        if (response.status !== 200 || response.headers.has('Content-Range') || response.headers.has('ETag')
          || response.headers.has('Accept-Ranges') || (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity'
          || original?.start !== start || original.end !== end - 1 || original.size !== prefix.size
          || response.headers.get('X-Stream-Raw-Bytes') !== String(length)
          || prefix.etag !== null && response.headers.get('X-Stream-Source-ETag') !== prefix.etag
          || response.headers.get('X-Stream-Keep-Tracks') !== keep.join(',')
          || delegated && response.headers.get('X-Stream-Strip-Mode') !== 'client-proxy') {
          await response.body?.cancel();
          throw Error('Invalid Cluster response');
        }
        const encoded = await boundedBody(response, Math.min(maxClusterBytes + clusterHeaderProbe, length + clusterHeaderProbe));
        retainedBytes += encoded.length;
        const stripped = matroskaElementHeader(encoded);
        if (stripped?.id !== CLUSTER_ID || stripped.payloadLength !== Infinity) throw Error('Invalid compact Cluster');
        // Keep the original file coordinates with an EBML Void after the transmitted blocks.
        // The large zero-filled payload is synthesized in the IO reader and never stored or downloaded.
        const keptLength = header.headerLength + encoded.length - stripped.headerLength;
        const gap = length - keptLength;
        const voidHeader = gap > 0 ? ebmlVoid(gap) : undefined;
        if (gap < 0 || (gap && !voidHeader) || encoded.length >= length) return null;
        const bytes = new Uint8Array(keptLength);
        bytes.set(probe.bytes.subarray(0, header.headerLength));
        bytes.set(encoded.subarray(stripped.headerLength), header.headerLength);
        strippedBytes += Math.max(0, length - encoded.length - probe.bytes.length);
        if (!fallbackReason) deliveryMode = response.headers.get('X-Stream-Strip-Mode') ?? deliveryMode;
        return { start, end, bytes, voidHeader };
      } catch {
        signal.throwIfAborted();
        if (original) useOriginal();
        if (fallbackUrl && candidate !== fallbackUrl) useServer(fallbackUrl);
      }
    }
    return null;
  }

  async function readWindow(position: number): Promise<ByteWindow> {
    const index = floorIndex(clusters, position);
    const start = clusters[index], limit = clusters[index + 1] ?? prefix.size;
    if (start !== undefined && position - start < maxClusterBytes) {
      let candidate = cache.get(start);
      if (!candidate) {
        if (cache.size >= 3) cache.delete(cache.keys().next().value!);
        candidate = compactCluster(start, limit);
        cache.set(start, candidate);
      }
      const compact = await candidate;
      if (compact && position < compact.end) return compact;
    }
    if (position < prefix.bytes.length) {
      const end = Math.min(prefix.bytes.length, limit);
      return { start: start ?? 0, end, bytes: prefix.bytes.subarray(start ?? 0, end) };
    }
    const { bytes, end } = await raw(position, Math.min(limit - 1, position + readAheadBytes - 1), prefix);
    return { start: position, end: end + 1, bytes };
  }

  return {
    bufferedRange(start: number, end: number) {
      if (!signal.aborted && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= 0 && end >= start && end < prefix.bytes.length) return prefix.bytes.slice(start, end + 1);
    },
    async previewRange(start: number, end: number, hover: AbortSignal) {
      signal.throwIfAborted();
      hover.throwIfAborted();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start
        || end >= prefix.size || end - start >= 512 * 1024) throw Error('Invalid preview range');
      // One speculative read per hover. Never renew a delegated ticket, retry a
      // retired route or switch the movie's delivery mode for a thumbnail.
      const url = delegated ? original : activeUrl;
      if (!url) throw Error('No preview origin');
      const headers = new Headers({ Range: 'bytes=' + start + '-' + end });
      if (prefix.etag && !prefix.etag.startsWith('W/')) headers.set('If-Range', prefix.etag);
      const response = await fetchMedia(url, { headers, signal: hover });
      const { bytes } = await readMatroskaRange(response, start, end, prefix);
      hover.throwIfAborted();
      signal.throwIfAborted();
      retainedBytes += bytes.length;
      return { status: response.status, bytes };
    },
    createLoader(Base: new () => object): SeekableMatroskaInput {
      return new class extends Base {
        #position = 0;
        #window: ByteWindow | undefined;
        #closed = false;
        get ext() { return 'mkv'; }
        get flags() { return 1 | 4; }
        get minBuffer() { return 4; }
        async open() { return signal.aborted ? ioAbort : 0; }
        async read(output: { length: number; set(bytes: Uint8Array, offset?: number): void }) {
          if (this.#closed || signal.aborted) return ioAbort;
          if (this.#position >= prefix.size) return ioEnd;
          if (!output.length) return 0;
          try {
            const previous = this.#window;
            const window = previous && this.#position >= previous.start && this.#position < previous.end ? previous : await readWindow(this.#position);
            if (this.#closed || signal.aborted) return ioAbort;
            this.#window = window;
            const position = this.#position - window.start, count = Math.min(output.length, window.end - this.#position);
            const written = writeWindow(output, window, position, count);
            this.#position += written;
            return written;
          } catch { return this.#closed || signal.aborted ? ioAbort : ioNetworkError; }
        }
        async seek(position: bigint) {
          if (this.#closed || signal.aborted) return ioAbort;
          if (position < 0n || position > BigInt(prefix.size)) return ioInvalidOperation;
          this.#position = Number(position);
          return 0;
        }
        async size() { return BigInt(prefix.size); }
        async stop() { this.#closed = true; this.#window = undefined; }
      }();
    },
    stats: () => ({ retainedBytes, strippedBytes, strippedTracks: strippedBytes > 0 ? tracks.length - keep.length : 0, deliveryMode, fallbackReason }),
  };
}

function writeWindow(output: { set(bytes: Uint8Array, offset?: number): void }, window: ByteWindow, position: number, count: number) {
  if (position < window.bytes.length) {
    const bytes = window.bytes.subarray(position, position + count);
    output.set(bytes);
    return bytes.length;
  }
  const header = window.voidHeader!;
  const headerPosition = position - window.bytes.length;
  if (headerPosition < header.length) {
    const bytes = header.subarray(headerPosition, headerPosition + count);
    output.set(bytes);
    return bytes.length;
  }
  const padding = zeros.subarray(0, count);
  output.set(padding);
  return padding.length;
}

async function boundedBody(response: Response, maxBytes: number) {
  if (!response.body) throw new Error('The Matroska response was empty');
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > maxBytes) throw new Error('The Matroska response exceeded its byte window');
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
