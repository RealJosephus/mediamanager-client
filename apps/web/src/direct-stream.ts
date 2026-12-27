import { streamAddress } from '@mediamanager/app-state/stream-address';
import { discardMedia, fetchMediaResponse } from '@mediamanager/libmedia-custom/media-range';

export interface ParsedDirectStream {
  readonly url: string;
  readonly title: string;
  readonly extension?: string;
  readonly isHls: boolean;
  readonly contentType?: string;
}

const nativeStreamTypes: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  m3u8: 'application/vnd.apple.mpegurl',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg; codecs=opus',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
};

const formats = new Map<string, string>([
  ...Object.entries(nativeStreamTypes).map(([ext, type]) => [type, ext] as const),
  ['application/x-mpegurl', 'm3u8'], ['audio/mpegurl', 'm3u8'], ['audio/x-mpegurl', 'm3u8'],
  ['application/dash+xml', 'mpd'], ['video/x-matroska', 'mkv'], ['audio/x-matroska', 'mka'],
  ['video/mp4', 'mp4'], ['audio/mp4', 'm4a'], ['audio/ogg', 'ogg'], ['audio/webm', 'webm'],
  ['audio/x-flac', 'flac'], ['audio/x-wav', 'wav'], ['video/mp2t', 'ts'], ['video/x-flv', 'flv'],
  ['video/quicktime', 'mov'], ['video/x-msvideo', 'avi'], ['video/mpeg', 'mpg'], ['video/ogg', 'ogv'],
]);

function playableType(type?: string, probe?: (mimeType: string) => boolean) {
  if (!type) return;
  if (probe ? probe(type) : typeof document === 'object' && document.createElement('video').canPlayType(type)) return type;
}

export function parseDirectStreamUrl(
  raw: string,
  canPlayType?: (mimeType: string) => boolean,
): ParsedDirectStream | null {
  const parsed = streamAddress(raw, false);
  if (!parsed) return null;
  const { url, title, extension } = parsed;
  const isHls = extension === 'm3u8';
  const candidateType = extension ? nativeStreamTypes[extension] : undefined;
  return {
    url: url.href,
    title,
    extension,
    isHls,
    contentType: playableType(candidateType, canPlayType),
  };
}

const probeBytes = 4096;
async function inspectPrefix(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(probeBytes);
  let length = 0;
  const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (length < bytes.length) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const part = value.subarray(0, bytes.length - length);
      bytes.set(part, length); length += part.length;
      const text = new TextDecoder().decode(bytes.subarray(0, length));
      if (/^\s*#EXTM3U(?:\s|$)/.test(text)) return 'm3u8';
      if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<MPD(?:\s|>)/.test(text)) return 'mpd';
      if (text.startsWith('fLaC')) return 'flac';
      if (text.startsWith('OggS')) return 'ogg';
      if (text.startsWith('ID3')) return 'mp3';
      if (text.startsWith('FLV')) return 'flv';
      if (length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)
        return bytes[8] === 77 && bytes[9] === 52 && bytes[10] === 65 ? 'm4a' : 'mp4';
      if (text.startsWith('RIFF') && text.slice(8, 12) === 'WAVE') return 'wav';
      if (text.startsWith('RIFF') && text.slice(8, 12) === 'AVI ') return 'avi';
      if (length >= 64 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
        return text.includes('webm') ? 'webm' : 'mkv';
      if (length >= 377 && bytes[0] === 71 && bytes[188] === 71 && bytes[376] === 71) return 'ts';
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function probe<T>(url: string, owner: AbortSignal, fetcher: typeof fetch,
  inspect: (response: Response, signal: AbortSignal) => Promise<T>) {
  owner.throwIfAborted();
  const transport = new AbortController();
  const signal = AbortSignal.any([owner, transport.signal]);
  const deadline = setTimeout(() => transport.abort(new DOMException('Media probe timed out', 'TimeoutError')), 15000);
  let response: Response | undefined;
  try {
    response = await fetchMediaResponse(fetcher, url, { headers: { Range: 'bytes=0-' + (probeBytes - 1) },
      credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal });
    signal.throwIfAborted();
    if (response.status >= 400) throw Error('media-http-' + response.status);
    const result = await inspect(response, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(deadline);
    // The player reopens the original URL. Stop a server that ignored Range
    // as soon as the format is known, even if reader cleanup is still pending.
    transport.abort();
    if (response) discardMedia(response);
  }
}

/** Bound probes even if the server ignores Range. A mislabeled movie must
 * never be buffered in full by the playlist parser. */
export async function confirmHls(url: string, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  return probe(url, signal, fetcher, async (response, lifetime) =>
    response.ok && await inspectPrefix(response, lifetime) === 'm3u8');
}

/** Some media servers expose a signed endpoint with no container name. Only
 * probe those endpoints, then let the player reopen the original signed URL. */
export async function resolveDirectStream(stream: ParsedDirectStream, signal: AbortSignal,
  fetcher: typeof fetch = fetch, canPlayType?: (mimeType: string) => boolean): Promise<ParsedDirectStream | undefined> {
  signal.throwIfAborted();
  if (stream.extension && !['php', 'aspx', 'cgi', 'ashx', 'jsp', 'bin'].includes(stream.extension)) return stream;
  return probe(stream.url, signal, fetcher, async (response, lifetime) => {
    if (response.status !== 200 && response.status !== 206) return;
    const range = response.headers.get('Content-Range');
    if (response.status === 206 && range && !/^bytes 0-\d+\/(?:\d+|\*)$/i.test(range)) return;
    const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    const extension = formats.get(type) ?? await inspectPrefix(response, lifetime);
    lifetime.throwIfAborted();
    if (!extension) return;
    const candidate = type === 'audio/webm' ? type : nativeStreamTypes[extension];
    return { ...stream, extension, isHls: extension === 'm3u8', contentType: playableType(candidate, canPlayType) };
  });
}
