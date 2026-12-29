import { validMatroskaWindows, type SourceMatroskaWindows } from '@mediamanager/plugin-sdk';
import { awaitMedia, boundedBody, checkMediaStatus, discardMedia, fetchMediaResponse, matchesMediaVersion, MediaHttpError, parseContentRange, rangeValidator,
  readMediaRange as readMatroskaRange, singleMediaBody, storageOrigin, withMediaReadDeadline, type MediaVersion, type RangeHeaders } from '@mediamanager/host-core/media-range';
export { readMatroskaRange };
import { CLUSTER_ID, matroskaElementHeader, maxEncodedClusterBytes, parseMatroskaCues, parseMatroskaHeaderIndex, readMatroskaHeaderIndex, validateClusterPayload,
  type IndexedBlock, type TrackClock } from './matroska-cues.ts';
import { ioEnd, ioInvalidOperation, ioNetworkError, ioAbort, type SeekableMediaInput } from './seekable-input.ts';

const readAheadBytes = 256 * 1024;
const zeros = new Uint8Array(64 * 1024);
const maxClusterBytes = 8 * 1024 * 1024;
const clusterHeaderProbe = 12;

export type MatroskaWindowEndpoint = SourceMatroskaWindows;

export type SeekableMatroskaInput = SeekableMediaInput;

interface ByteWindow {
  start: number;
  end: number;
  nextCluster?: number;
  offsets: number[];
  pieces: Uint8Array[];
}

export function byteWindow(start: number, bytes: Uint8Array): ByteWindow {
  return { start, end: start + bytes.length, offsets: [0], pieces: [bytes] };
}

function append(window: ByteWindow, bytes: Uint8Array, length = bytes.length) {
  if (!length) return;
  window.offsets.push(window.end - window.start);
  window.pieces.push(bytes);
  window.end += length;
}

function mediaUrl(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid Matroska address');
  return url;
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

export async function openMatroskaWindows({ descriptor, rangeHeaders: fields, audioIndices, selectedAudioIndex, signal, fetcher = fetch, originalUrl, renew }: {
  descriptor: MatroskaWindowEndpoint;
  rangeHeaders: RangeHeaders;
  audioIndices: readonly number[];
  selectedAudioIndex?: number;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  originalUrl?: string;
  renew?: () => Promise<MatroskaWindowEndpoint | undefined>;
}) {
  if (selectedAudioIndex === undefined || audioIndices.length < 2
    || new Set(audioIndices).size !== audioIndices.length
    || Array.from(audioIndices).some(index => !Number.isSafeInteger(index) || index < 0)) return;
  const targetAudio = audioIndices.indexOf(selectedAudioIndex);
  if (targetAudio < 0 || !validMatroskaWindows(descriptor)) return;
  const delegated = descriptor.expiresAtMs !== undefined;
  if (delegated && !renew) return;
  const initialUrl = mediaUrl(descriptor.endpoint);
  const fallbackUrl = !delegated && descriptor.fallbackEndpoint ? mediaUrl(descriptor.fallbackEndpoint) : undefined;
  let activeUrl = initialUrl;
  const original = delegated && originalUrl ? mediaUrl(originalUrl) : undefined;
  let renewal: Promise<MatroskaWindowEndpoint | undefined> | undefined;
  let strippedBytes = 0, retainedBytes = 0, deliveryMode: string | undefined, fallbackReason: string | undefined;
  let retired = false;
  let unversionedOrigin: string | undefined;
  async function endpoint(cursor?: AbortSignal) {
    signal.throwIfAborted();
    cursor?.throwIfAborted();
    if (!delegated) return activeUrl;
    if (retired) throw Error('Window ticket unavailable');
    renewal ??= awaitMedia(Promise.resolve(renew?.()), AbortSignal.any([signal, AbortSignal.timeout(15000)]))
      .finally(() => { renewal = undefined; });
    const next = await (cursor ? awaitMedia(renewal, cursor) : renewal);
    signal.throwIfAborted();
    cursor?.throwIfAborted();
    if (retired || !validMatroskaWindows(next, descriptor)) throw Error('Window ticket unavailable');
    return mediaUrl(next.endpoint);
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
  async function fetchMedia<T>(url: URL, init: RequestInit, account: typeof received,
    consume: (response: Response, progress: typeof received, lifetime: AbortSignal) => Promise<T>) {
    const owner = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    return withMediaReadDeadline(owner, async (lifetime, progress) => {
      const response = await fetchMediaResponse(fetcher, url, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        ...(delegated ? { redirect: 'error' } : {}), signal: lifetime });
      const origin = storageOrigin(url.href, response, fields);
      if (response.ok && (origin === undefined || unversionedOrigin !== undefined && origin !== unversionedOrigin)) {
        discardMedia(response);
        throw Error('Unverified Matroska storage change');
      }
      return consume(response, progress, lifetime);
    }, account);
  }
  function received(count: number) { retainedBytes += count; }
  async function readRange(url: URL, start: number, end: number, expected?: MediaVersion, cursor?: AbortSignal, account = received) {
    cursor?.throwIfAborted();
    const headers = new Headers({ Range: 'bytes=' + start + '-' + end });
    const validator = rangeValidator(expected);
    if (validator) headers.set('If-Range', validator);
    return fetchMedia(url, { headers, signal: cursor ?? null }, account, async (response, progress, lifetime) => ({
      ...await readMatroskaRange(response, start, end, expected, progress, lifetime, fields), status: response.status, origin: storageOrigin(url.href, response, fields),
    }));
  }
  async function raw(start: number, end: number, expected?: MediaVersion, cursor?: AbortSignal,
    { account = received, attachment = false, select = delegated ? useOriginal : useServer, serverOnly = false }: {
      account?: typeof received; attachment?: boolean; select?: typeof useServer; serverOnly?: boolean;
    } = {}) {
    const read = (url: URL) => readRange(url, start, end, expected, cursor, account);
    async function server(url: URL) {
      const result = await read(url);
      signal.throwIfAborted();
      cursor?.throwIfAborted();
      if (!attachment) select(url);
      return result;
    }
    if (serverOnly && fallbackUrl) return server(fallbackUrl);
    if (retired && original) return server(original);
    let address: URL | undefined;
    try {
      address = await endpoint(cursor);
      const result = await read(address);
      if (!attachment && delegated && !retired) deliveryMode = 'client-proxy';
      return result;
    } catch (error) {
      signal.throwIfAborted();
      cursor?.throwIfAborted();
      // Only a delegated endpoint uses a separate, revocable ticket. Its
      // denial says nothing about the owner's permission on the original.
      if (delegated && !rangeValidator(expected) && error instanceof MediaHttpError) throw Error('Window ticket unavailable');
      if (!attachment && !delegated && error instanceof MediaHttpError && error.refused) throw error;
      if (expected && !rangeValidator(expected)) throw error;
      if (fallbackUrl && address?.href !== fallbackUrl.href) return server(fallbackUrl);
      if (!original || !expected) throw error;
      if (!attachment) retired = true;
      return server(original);
    }
  }
  let prefix = await raw(0, sizeProbe - 1);
  const validator = rangeValidator(prefix);
  // Keep the first successful route for unversioned media. A second URL
  // or storage host can serve a different edition with the same length.
  if (!validator) {
    if (prefix.origin === undefined) return;
    unversionedOrigin = prefix.origin;
  }
  const alternate = validator ? fallbackUrl : undefined;
  let header = parseMatroskaHeaderIndex(prefix.bytes, prefix.size);
  // Large attachments can precede either the track table or inline Cues.
  // Retain every verified byte for the demuxer, font loader and timeline.
  if ((!header?.tracks || header.cuesOffset === undefined && !header.clusterOffsets.length) && prefix.size > sizeProbe) {
    const extended = await raw(sizeProbe, Math.min(4 * readAheadBytes, prefix.size) - 1, prefix);
    const bytes = new Uint8Array(prefix.bytes.length + extended.bytes.length);
    bytes.set(prefix.bytes); bytes.set(extended.bytes, prefix.bytes.length);
    prefix = { ...prefix, end: extended.end, bytes };
    header = await readMatroskaHeaderIndex(bytes, prefix.size, async (start, end) => (await raw(start, end, prefix)).bytes);
  } else if (header && !header.clusterOffsets.length && prefix.size > prefix.bytes.length) {
    // A front SeekHead may point to Cues past a large font or cover. The
    // Segment Info carrying a non-default timestamp scale can follow it.
    header = await readMatroskaHeaderIndex(prefix.bytes, prefix.size, async (start, end) => (await raw(start, end, prefix)).bytes);
  }
  if (!header?.tracks?.length || header.cuesOffset === undefined) return;
  const tracks = header.tracks;
  const segmentEnd = header.segmentEnd ?? prefix.size;
  const boundaries = header.boundaries;
  const audio = tracks.filter(track => track.type === 2);
  // The decoder reads a uint32 VINT. Its value has no relation to the
  // number of streams, or to the source API's stream index.
  if (audio.length !== audioIndices.length
    || tracks.some(track => track.number > 0xffffffff)
    || new Set(tracks.map(track => track.number)).size !== tracks.length) return;
  const keep = tracks.filter(track => track.type !== 2 || track.number === audio[targetAudio]?.number).map(track => track.number);
  if (keep.length > 255 || keep.length === tracks.length || !tracks.some(track => track.type === 1)) return;
  let cues = header.cuesInline;
  if (!cues) {
    const start = header.cuesOffset;
    if (start + clusterHeaderProbe > segmentEnd) return;
    const probe = await raw(start, start + clusterHeaderProbe - 1, prefix);
    const element = matroskaElementHeader(probe.bytes);
    if (!element || element.id !== 0x1c53bb6b || !(element.payloadLength > 0 && element.payloadLength <= maxClusterBytes)) return;
    const payload = start + element.headerLength;
    if (payload + element.payloadLength > segmentEnd) return;
    cues = (await raw(payload, payload + element.payloadLength - 1, prefix)).bytes;
  }
  const entries = parseMatroskaCues(cues, header.segmentDataOffset, header.timestampScaleNs, segmentEnd);
  if (!entries.length) return;
  const trackNumbers = new Set(tracks.map(track => track.number));
  const firstPossibleCluster = header.firstCluster ?? header.segmentDataOffset;
  const keptTracks = new Set(keep);
  const indexed = new Map<number, Map<number, IndexedBlock>>();
  const timed = new Map<number, Map<number, Set<number>>>();
  const videoTracks = new Set(tracks.filter(track => track.type === 1).map(track => track.number));
  const clocks = new Map<number, TrackClock>();
  for (const track of tracks) if (track.timestampScale !== undefined || track.codecDelayNs || track.lacing === false) {
    clocks.set(track.number, { scale: track.timestampScale ?? 1, delayTicks: (track.codecDelayNs ?? 0) / header.timestampScaleNs,
      ...(track.lacing === false && { lacing: false }) });
  }
  for (const { clusterOffset, relativePosition, trackNumber, timeSeconds } of entries) {
    if (!trackNumbers.has(trackNumber) || clusterOffset < firstPossibleCluster || clusterOffset > segmentEnd - 5) return;
    if (!keptTracks.has(trackNumber)) continue;
    const time = videoTracks.has(trackNumber) ? Math.round(timeSeconds * 1e9 / header.timestampScaleNs) : undefined;
    if (time !== undefined && !Number.isSafeInteger(time)) return;
    if (relativePosition === undefined) {
      // Without a relative offset, a truncated response may still end at a
      // valid element boundary. Require the indexed video frames by time.
      if (time !== undefined) {
        let byTrack = timed.get(clusterOffset);
        if (!byTrack) timed.set(clusterOffset, byTrack = new Map());
        let times = byTrack.get(trackNumber);
        if (!times) byTrack.set(trackNumber, times = new Set());
        times.add(time);
      }
      continue;
    }
    let positions = indexed.get(clusterOffset);
    if (!positions) indexed.set(clusterOffset, positions = new Map());
    const prior = positions.get(relativePosition);
    if (prior && (prior.track !== trackNumber || prior.time !== time)) return;
    positions.set(relativePosition, time === undefined ? { track: trackNumber } : { track: trackNumber, time });
  }
  const clusters = [...new Set(entries.map(cue => cue.clusterOffset).concat(header.clusterOffsets))].sort((a, b) => a - b);
  if (!clusters.length || (!descriptor.layoutParameter && clusters.every(cluster => indexed.has(cluster)))) return;
  type ClusterRead = ByteWindow | 'server-range' | null;
  const pending = new Map<number, { controller: AbortController; readers: number; result: Promise<ClusterRead> }>();
  const buffered = new Map<number, ByteWindow | null>();

  async function compactCluster(start: number, limit: number, request: AbortSignal): Promise<ClusterRead> {
    let positions = indexed.get(start);
    // A muxer can start a new Cluster without writing a CuePoint. Without
    // an indexed video time, require an exact map of the original payload.
    if (!timed.has(start) && descriptor.layoutParameter) positions ??= new Map();
    limit = Math.min(limit, boundaries[floorIndex(boundaries, start) + 1] ?? prefix.size);
    if (retired || (positions && !descriptor.layoutParameter) || limit - start <= clusterHeaderProbe) return null;
    // Include failed bodies and retries in the cost of this particular window.
    // Other decoders and previews can be downloading unrelated ranges concurrently.
    let downloaded = 0;
    function account(count: number) { downloaded += count; received(count); }
    // A replacement probe proves only twelve bytes. Keep its route private
    // until the cursor receives a verified Cluster or original range.
    let recover = false;
    const rawRoute = () => recover ? 'server-range' as const : null;
    const probe = await raw(start, start + clusterHeaderProbe - 1, prefix, request, {
      account, select: () => { recover = true; },
    });
    request.throwIfAborted();
    const header = matroskaElementHeader(probe.bytes);
    if (!header || header.id !== CLUSTER_ID) return rawRoute();
    // Unknown-size Clusters need an exact map, even without relative cues.
    // The following indexed sibling or Segment end supplies the upper bound.
    if (header.payloadLength === Infinity) {
      if (!descriptor.layoutParameter) return rawRoute();
      positions ??= new Map();
    }
    const end = header.payloadLength === Infinity ? limit : start + header.headerLength + header.payloadLength;
    const length = end - start;
    if (end > limit || length > maxClusterBytes) return rawRoute();
    const encodedLimit = maxEncodedClusterBytes(length - header.headerLength, !!positions);
    for (const candidate of new Set([recover ? alternate : activeUrl, alternate])) {
      if (!candidate || retired) continue;
      try {
        const base = candidate === initialUrl ? await endpoint(request) : candidate;
        request.throwIfAborted();
        // Mutating base.searchParams would re-encode the source's signed query.
        const query = new URLSearchParams();
        query.set(descriptor.windowParameter, start + '-' + (end - 1));
        query.set(descriptor.tracksParameter, keep.join(','));
        if (positions && descriptor.layoutParameter) query.set(descriptor.layoutParameter, 'sparse');
        const separator = base.search ? '&' : base.href.endsWith('?') ? '' : '?';
        const url = new URL(base.href + separator + query);
        const headers = validator ? { 'If-Range': validator } : undefined;
        const { response, encoded } = await fetchMedia(url, { headers, signal: request,
          ...(descriptor.windowRedirect === null && { redirect: 'error' }) }, account, async (response, progress, lifetime) => {
          if (descriptor.windowRedirect !== undefined && response.redirected) {
            // Only a window redirected to the approved service uses a separate
            // grant. The account endpoint still enforces its own denials.
            if (!descriptor.windowRedirect || response.url.split('?')[0] !== descriptor.windowRedirect || !response.ok) {
              discardMedia(response);
              throw Error('Window proxy unavailable');
            }
          }
          checkMediaStatus(response);
          const original = parseContentRange(response.headers.get(fields.windowRange));
          const declared = response.headers.get('Content-Length');
          const rawBytes = response.headers.get(fields.rawBytes);
          if (response.status !== 200 || response.headers.has('Content-Range') || response.headers.has('ETag') || response.headers.has('Last-Modified')
            || declared !== null && (!/^\d+$/.test(declared) || Number(declared) < 7 || Number(declared) > encodedLimit)
            || response.headers.get(fields.layout) !== (positions ? 'sparse' : null)
            || response.headers.has('Accept-Ranges') || !singleMediaBody(response.headers)
            || [fields.retainedBytes, fields.removedTracks, fields.removedBytes].some(name => response.headers.has(name))
            || original?.start !== start || original.end !== end - 1 || original.size !== prefix.size
            || !rawBytes || !/^\d+$/.test(rawBytes) || Number(rawBytes) !== length
            || !matchesMediaVersion(prefix, response.headers.get(fields.sourceTag), response.headers.get(fields.sourceModified))
            || response.headers.get(fields.tracks) !== keep.join(',')
            || delegated && response.headers.get(fields.delivery) !== 'client-proxy') {
            discardMedia(response);
            throw Error('Invalid Cluster response');
          }
          const encoded = await boundedBody(response, declared === null ? encodedLimit : Number(declared), progress, lifetime);
          if (declared !== null && Number(declared) !== encoded.length) throw Error('Incomplete Cluster response');
          return { response, encoded };
        });
        request.throwIfAborted();
        const stripped = matroskaElementHeader(encoded);
        if (stripped?.id !== CLUSTER_ID || stripped.payloadLength !== Infinity) throw Error('Invalid compact Cluster');
        const payload = encoded.subarray(stripped.headerLength);
        const result = byteWindow(start, probe.bytes.subarray(0, header.headerLength));
        const gaps = validateClusterPayload(payload, length - header.headerLength, positions, keptTracks, timed.get(start), clocks);
        if (positions) {
          let from = 0;
          for (const gap of gaps) {
            append(result, payload.subarray(from, gap.start));
            const padding = ebmlVoid(gap.length);
            if (!padding) throw Error('Invalid virtual Void size');
            append(result, padding, gap.length);
            from = gap.end;
          }
          append(result, payload.subarray(from));
        } else {
          append(result, payload);
          if (result.end !== end) {
            const length = end - result.end, padding = ebmlVoid(length);
            if (!padding) return rawRoute();
            append(result, padding, length);
          }
        }
        if (result.end !== end) throw Error('Invalid reconstructed Cluster length');
        // Only a fully verified Cluster can identify the next sibling.
        // Never search packet bytes for a Cluster signature after a seek.
        if (descriptor.layoutParameter && end < limit) result.nextCluster = end;
        request.throwIfAborted();
        if (candidate === fallbackUrl) useServer(candidate);
        strippedBytes += Math.max(0, length - downloaded);
        if (!fallbackReason) deliveryMode = response.headers.get(fields.delivery) ?? deliveryMode;
        return result;
      } catch (error) {
        request.throwIfAborted();
        if (!delegated && error instanceof MediaHttpError && error.refused) throw error;
        if (descriptor.windowRedirect !== undefined && error instanceof MediaHttpError && error.status === 409) {
          // A disabled or withdrawn policy leaves the ordinary file route intact.
          retired = true;
          fallbackReason = 'Window service unavailable';
          return rawRoute();
        }
        if (original && validator) retired = true;
        if (alternate && candidate !== alternate) recover = true;
      }
    }
    return rawRoute();
  }

  // Keep active reads separate from the LRU. Each decoder owns one subscription
  // through both the header probe and the body, even when it seeks mid-request.
  async function sharedCluster(start: number, limit: number, cursor: AbortSignal) {
    cursor.throwIfAborted();
    const hit = buffered.get(start);
    if (hit !== undefined) {
      buffered.delete(start);
      buffered.set(start, hit);
      return hit;
    }
    let active = pending.get(start);
    if (!active) {
      const controller = new AbortController();
      const request = AbortSignal.any([signal, controller.signal]);
      const result = compactCluster(start, limit, request).then<ClusterRead>(window => {
        request.throwIfAborted();
        // A failed fallback is specific to the current subscribers. Never
        // remember it on behalf of a later seek to the same Cluster.
        if (window === 'server-range') return window;
        if (buffered.size >= 3) buffered.delete(buffered.keys().next().value!);
        buffered.set(start, window);
        return window;
      }).finally(() => {
        if (pending.get(start)?.controller === controller) pending.delete(start);
      });
      active = { controller, readers: 0, result };
      pending.set(start, active);
    }
    const read = active;
    read.readers++;
    const release = () => {
      if (--read.readers === 0 && pending.get(start) === read) {
        pending.delete(start);
        read.controller.abort();
      }
    };
    cursor.addEventListener('abort', release, { once: true });
    try { return await read.result; }
    finally {
      cursor.removeEventListener('abort', release);
      if (!cursor.aborted) release();
    }
  }

  async function readWindow(position: number, cursor: AbortSignal, nextCluster?: number): Promise<ByteWindow> {
    const index = floorIndex(clusters, position);
    const limit = clusters[index + 1] ?? prefix.size;
    let start = nextCluster === position ? position : clusters[index];
    for (const window of buffered.values()) {
      if (window && position >= window.start && position < window.end) { start = window.start; break; }
    }
    let serverOnly = false;
    // A previous cue cannot cover a later top-level element. In particular,
    // traversing the final Cues must not reload an evicted video Cluster.
    const boundary = boundaries[floorIndex(boundaries, position)];
    if (start !== undefined && position < segmentEnd && position - start < maxClusterBytes &&
        (boundary === undefined || start >= boundary)) {
      const compact = await sharedCluster(start, limit, cursor);
      cursor.throwIfAborted();
      if (compact === 'server-range') serverOnly = true;
      else if (compact && position < compact.end) return compact;
    }
    if (position < prefix.bytes.length) {
      const end = Math.min(prefix.bytes.length, limit);
      return byteWindow(position, prefix.bytes.subarray(position, end));
    }
    const { bytes } = await raw(position, Math.min(limit - 1, position + readAheadBytes - 1), prefix, cursor, { serverOnly });
    return byteWindow(position, bytes);
  }

  return {
    trackClock(track: number) { return clocks.get(track); },
    // Attachments have absolute offsets in the original file. A font lookup
    // must use a raw range and must not retire the video route on failure.
    async readAttachmentRange(start: number, end: number, cursor: AbortSignal) {
      signal.throwIfAborted();
      cursor.throwIfAborted();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start
        || end >= prefix.size || end - start >= maxClusterBytes) throw Error('Invalid attachment range');
      if (end < prefix.bytes.length) return prefix.bytes.slice(start, end + 1);
      const missing = Math.max(start, prefix.bytes.length);
      const { bytes } = await raw(missing, end, prefix, cursor, { attachment: true });
      signal.throwIfAborted();
      cursor.throwIfAborted();
      if (missing === start) return bytes;
      const attachment = new Uint8Array(end - start + 1);
      attachment.set(prefix.bytes.subarray(start));
      attachment.set(bytes, missing - start);
      return attachment;
    },
    bufferedRange(start: number, end: number) {
      if (signal.aborted || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end < start || end >= prefix.size || end - start >= 512 * 1024) return;
      // Compact windows without relative positions are addressed by timestamp.
      // Skipping other tracks may bring a full keyframe inside the preview limit.
      const cached = buffered.get(start);
      // The requested span may exceed the read-ahead while its keyframe
      // already fits. A partial local hit must not trigger a network probe.
      if (!cached) return start < prefix.bytes.length ? prefix.bytes.slice(start, end + 1) : undefined;
      const result = new Uint8Array(Math.min(end + 1, cached.end) - start);
      writeWindow(result, cached, 0, result.length);
      return result;
    },
    async previewRange(start: number, end: number, hover: AbortSignal) {
      signal.throwIfAborted();
      hover.throwIfAborted();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start
        || end >= prefix.size || end - start >= 512 * 1024) throw Error('Invalid preview range');
      // One speculative read per hover. Never renew a delegated ticket, retry a
      // retired route or switch the movie's delivery mode for a thumbnail.
      const url = delegated ? validator && original : activeUrl;
      if (!url) throw Error('No preview origin');
      const { status, bytes } = await readRange(url, start, end, prefix, hover);
      hover.throwIfAborted();
      signal.throwIfAborted();
      return { status, bytes };
    },
    createLoader(Base: new () => object, failed?: (error: MediaHttpError) => void): SeekableMatroskaInput {
      return createMatroskaLoader(Base, prefix.size, signal, readWindow, failed);
    },
    stats: () => ({ retainedBytes, strippedBytes, strippedTracks: strippedBytes > 0 ? tracks.length - keep.length : 0, deliveryMode, fallbackReason }),
  };
}

function writeWindow(output: { set(bytes: Uint8Array, offset?: number): void }, window: ByteWindow, position: number, count: number) {
  // Only the Void header occupies memory. Synthesize the rest directly in the
  // demuxer's buffer, including reads beginning in the middle of a removed block.
  let written = 0;
  for (let index = floorIndex(window.offsets, position); written < count; index++) {
    const bytes = window.pieces[index]!;
    const offset = position + written - window.offsets[index]!;
    const end = Math.min(position + count, window.offsets[index + 1] ?? window.end - window.start);
    if (offset < bytes.length) {
      const slice = bytes.subarray(offset, offset + end - position - written);
      output.set(slice, written);
      written += slice.length;
    }
    while (position + written < end) {
      const padding = zeros.subarray(0, end - position - written);
      output.set(padding, written);
      written += padding.length;
    }
  }
  return written;
}

export function createMatroskaLoader(Base: new () => object, size: number, signal: AbortSignal,
  readWindow: (position: number, cursor: AbortSignal, nextCluster?: number) => Promise<ByteWindow>,
  failed?: (error: MediaHttpError) => void): SeekableMatroskaInput {
  // The picture and companion audio loaders may be awaiting the same range.
  // A seek must end this reader's wait without cancelling the other decoder.
  async function loadAtCursor(position: number, reader: AbortSignal, nextCluster?: number) {
    const cursor = AbortSignal.any([signal, reader]);
    let cancel!: () => void;
    const interrupted = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    cursor.addEventListener('abort', cancel, { once: true });
    try { return await Promise.race([readWindow(position, cursor, nextCluster), interrupted]); }
    finally { cursor.removeEventListener('abort', cancel); }
  }

  return new class extends Base {
    #position = 0;
    #window: ByteWindow | undefined;
    #cursor = new AbortController();
    #pending: Promise<ByteWindow | undefined> | undefined;
    get ext() { return 'mkv'; }
    get flags() { return 1 | 4; }
    get minBuffer() { return 4; }
    async open() { return this.#cursor.signal.aborted || signal.aborted ? ioAbort : 0; }
    async read(output: { length: number; set(bytes: Uint8Array, offset?: number): void }) {
      const cursor = this.#cursor.signal;
      try {
        while (!cursor.aborted && !signal.aborted) {
          if (this.#position >= size) return ioEnd;
          if (!output.length) return 0;
          const window = this.#window;
          if (window && this.#position >= window.start && this.#position < window.end) {
            const count = Math.min(output.length, window.end - this.#position);
            const written = writeWindow(output, window, this.#position - window.start, count);
            this.#position += written;
            return written;
          }
          // Concurrent reads resume in order. The first can exhaust this
          // window, so check the current bounds again before copying.
          const pending = this.#pending ??= loadAtCursor(this.#position, cursor, window?.nextCluster);
          try {
            const next = await pending;
            if (pending === this.#pending) this.#window = next;
          } finally {
            if (pending === this.#pending) this.#pending = undefined;
          }
        }
        return ioAbort;
      } catch (error) {
        if (cursor.aborted || signal.aborted) return ioAbort;
        // The demuxer can turn a negative result into EOF. Notify the
        // playback owner first, and only for a still outstanding media read.
        if (error instanceof MediaHttpError) failed?.(error);
        return ioNetworkError;
      }
    }
    async seek(position: bigint) {
      if (this.#cursor.signal.aborted || signal.aborted) return ioAbort;
      if (position < 0n || position > BigInt(size)) return ioInvalidOperation;
      this.#cursor.abort();
      this.#cursor = new AbortController();
      this.#pending = undefined;
      this.#position = Number(position);
      return 0;
    }
    async size() { return BigInt(size); }
    async stop() {
      this.#cursor.abort();
      this.#pending = undefined;
      this.#window = undefined;
    }
  }();
}
