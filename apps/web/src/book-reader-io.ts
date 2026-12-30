import type { BookState, ReadingPhase } from '@mediamanager/app-state/reading';
import { Reader, HttpReader, Uint8ArrayReader, ZipReader, type CreateReadableOptions, type FileEntry, type HttpOptions } from '@zip.js/zip.js/external';
import { originalMediaBytes } from '@mediamanager/host-core/media-range';
import { singleMediaContentType, type SourceBookManifest } from '@mediamanager/plugin-sdk';
import { InvalidLibraryAsset, readLibraryAsset, routesLibraryAsset } from './library-asset.ts';

export const maxPageBytes = 64 * 1024 * 1024;
const maxArchiveBytes = 256 * 1024 * 1024;
const maxEntries = 65_536;
const pages = new Map([
  ['png', 'image/png'], ['jpeg', 'image/jpeg'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'],
  ['gif', 'image/gif'], ['bmp', 'image/bmp'], ['avif', 'image/avif'],
]);
const naturalOrder = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
export const comparePageNames = (a: string, b: string) => naturalOrder.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

export function comicPageType(name: string) {
  if (name.split(/[\\/]/u).some(part => part === '__MACOSX' || part.startsWith('.'))) return;
  return pages.get(name.split('.').at(-1)?.toLowerCase() ?? '');
}

export function bookUrl(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('address');
  return url.href;
}

export function fetchBook(url: string, signal: AbortSignal, init?: RequestInit) {
  if (routesLibraryAsset(url)) {
    return readLibraryAsset(bookUrl(url), false, init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      new Headers(init?.headers).get('range'));
  }
  return fetch(bookUrl(url), { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
}

export class BookRangeUnavailable extends Error {
  readonly response: Response;
  constructor(response: Response) {
    super('The server did not return a book range');
    this.response = response;
  }
}

export interface BookBytes {
  size: number;
  read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}
export type ReaderBook = Omit<SourceBookManifest, 'url'> & BookState & {
  // An intercepted response must expose the source's status and metadata
  // for both whole archives and individual byte ranges.
  fetchFile?: typeof fetchBook;
  // Hermes needs its native response adapter for stream-backed bodies.
  rangeResponse?: (body: ReadableStream<Uint8Array>, init: ResponseInit) => Response;
} & (
  { url: string; bytes?: never } | { bytes: Blob | BookBytes; url?: never }
);
export type ReportPhase = (value: ReadingPhase) => void;

class FileReader extends Reader<Blob | BookBytes> {
  private readonly file: Blob | BookBytes;
  private readonly signal: AbortSignal;
  constructor(file: Blob | BookBytes, signal: AbortSignal) {
    super(file);
    if (!Number.isSafeInteger(file.size) || file.size < 1) throw Error('Empty book');
    this.size = file.size;
    this.file = file;
    this.signal = signal;
  }
  async readUint8Array(offset: number, length: number) {
    this.signal.throwIfAborted();
    if (![offset, length].every(x => Number.isSafeInteger(x) && x >= 0)) throw Error('Invalid byte range');
    const count = Math.min(length, this.size - offset);
    if (count <= 0) return new Uint8Array(0);
    if (this.file instanceof Blob) {
      const data = await this.file.slice(offset, offset + count).arrayBuffer();
      this.signal.throwIfAborted();
      if (data.byteLength !== count) throw Error('Incomplete file');
      return new Uint8Array(data);
    }
    const data = new Uint8Array(count);
    for (let cursor = 0; cursor < count; cursor += 262144) {
      this.signal.throwIfAborted();
      const requested = Math.min(count - cursor, 262144);
      const slice = await this.file.read(offset + cursor, requested, this.signal);
      this.signal.throwIfAborted();
      if (slice.length !== requested) throw Error('Incomplete file');
      data.set(slice, cursor);
    }
    return data;
  }
}

// A headers-only response can leave WebKit waiting for the first byte even on abort.
// Bound the length probe independently of the actual page transfers.
async function probeLength(request: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request(AbortSignal.any([signal, controller.signal])), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, 15000);
    })]);
  } finally { clearTimeout(timer); }
}

// zip.js searches for the end record in the final 22 bytes plus a possible
// 65,535-byte comment. Reuse those bytes for the directory, local headers and
// compressed entries. In particular, a small EPUB chapter can otherwise make
// several trips through the native HTTP bridge for bytes we already have.
class BookHttpReader extends HttpReader {
  private readonly lifetime: AbortSignal;
  private readonly cacheTail: boolean;
  private tail?: Uint8Array;

  constructor(url: string, lifetime: AbortSignal, cacheTail: boolean, options: HttpOptions) {
    super(url, options);
    this.lifetime = lifetime;
    this.cacheTail = cacheTail;
  }

  async readUint8Array(offset: number, length: number) {
    this.lifetime.throwIfAborted();
    if (this.tail && offset >= this.size - this.tail.length) {
      const start = offset - (this.size - this.tail.length);
      return this.tail.slice(start, start + length);
    }
    const data = await super.readUint8Array(offset, length);
    this.lifetime.throwIfAborted();
    if (this.cacheTail && data.length && data.length <= 22 + 65535 && offset + data.length === this.size) {
      // Consumers may transfer or mutate the returned array.
      this.tail = data.slice();
    }
    return data;
  }

  createReadable(options: CreateReadableOptions = {}) {
    this.lifetime.throwIfAborted();
    const offset = options.offset ?? 0;
    if (this.tail && offset >= this.size - this.tail.length) {
      const source = new Uint8ArrayReader(this.tail).createReadable({ ...options, offset: offset - (this.size - this.tail.length) });
      // The entry can be opened before another read discovers a replacement
      // and consumed only afterwards. Gate each pull on the original lifetime.
      const signal = this.lifetime;
      return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { signal.throwIfAborted(); controller.enqueue(chunk); },
      }), { signal });
    }
    return super.createReadable(options);
  }
}

function encoded(response: Response) {
  const encoding = response.headers.get('Content-Encoding');
  return encoding !== null && encoding.trim().toLowerCase() !== 'identity';
}

function bookLength(response: Response) {
  const value = response.headers.get('Content-Length');
  if (value === null) return;
  const size = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(size) || size < 1) throw Error('Invalid book range');
  return size;
}

function bookRangeSize(response: Response, range: string, sizeOnly: boolean) {
  if (!originalMediaBytes(response.headers)) throw new Error('Invalid book range');
  const length = bookLength(response);
  if (sizeOnly) {
    if (length === undefined) throw new Error('Missing book length');
    const extent = response.headers.get('Content-Range');
    if (extent !== null && extent.trim().toLowerCase() !== 'bytes 0-' + (length - 1) + '/' + length) throw new Error('Invalid book range');
    return { size: length, count: length };
  }
  const bounds = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!bounds) throw new Error('Invalid book range');
  const start = Number(bounds[1]), end = Number(bounds[2]);
  const count = end - start + 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(count) || count < 1
    || (length !== undefined && length !== count)) throw new Error('Invalid book range');
  const extent = response.headers.get('Content-Range');
  if (extent === null && response.type === 'cors' && length !== undefined) return { count };
  const match = extent && /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(extent.trim());
  if (!match || Number(match[1]) !== start || Number(match[2]) !== end) throw new Error('Invalid book range');
  if (match[3] === '*') return { count };
  const size = Number(match[3]);
  if (!Number.isSafeInteger(size) || size <= end) throw new Error('Invalid book range');
  return { size, count };
}

function checkedBody(response: Response, signal: AbortSignal, expected: number | undefined, limit: number, report?: ReportPhase,
  changed?: AbortController) {
  if (!response.body) throw Error('Missing book body');
  function invalid(): never {
    const error = Error('Invalid book range');
    changed?.abort(error);
    throw error;
  }
  let length = 0;
  let last: Uint8Array | undefined;
  return response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      signal.throwIfAborted();
      if (!chunk.byteLength) return;
      length += chunk.byteLength;
      if (expected !== undefined && length > expected) invalid();
      if (length > limit) throw Error('archive-limit');
      report?.({ stage: 'loading', done: length, total: expected });
      // zip.js cancels the stream as soon as it receives the requested count.
      // Withhold the final chunk until EOF proves the source did not overrun.
      if (length === expected) last = chunk;
      else controller.enqueue(chunk);
    },
    flush(controller) {
      signal.throwIfAborted();
      if (!length || (expected !== undefined && length !== expected)) invalid();
      if (last) controller.enqueue(last);
    },
  }), { signal });
}

export function completeBookBody(response: Response, signal: AbortSignal, report?: ReportPhase, limit = maxArchiveBytes) {
  try {
    signal.throwIfAborted();
    if (response.status !== 200 || response.headers.has('Content-Range') ||
      !singleMediaContentType(response.headers.get('Content-Type'))) throw Error('Incomplete book');
    const length = encoded(response) ? undefined : bookLength(response);
    if (length !== undefined && length > limit) throw Error('archive-limit');
    return checkedBody(response, signal, length, limit, report);
  } catch (reason) {
    void response.body?.cancel().catch(() => undefined);
    throw reason;
  }
}

export function bookHttpReader(book: ReaderBook, signal: AbortSignal) {
  if (book.bytes) return new FileReader(book.bytes, signal);
  const fetchRange = book.fetchFile ?? fetchBook;
  const changed = new AbortController();
  const lifetime = AbortSignal.any([signal, changed.signal]);
  let total: number | undefined;
  let version: string | null = null, modified: string | null = null;
  let probing = true;
  return new BookHttpReader(bookUrl(book.url), lifetime, book.format !== 'pdf', {
    maximumRangeSize: 8 * 1024 * 1024, forceRangeRequests: true,
    async fetch(url, init) {
      // zip.js requests the length separately when CORS hides Content-Range. The original-file routes
      // accept GET. Read the safelisted length of the range starting at zero and cancel its body.
      const sizeOnly = init?.method === 'HEAD';
      const headers = new Headers(init?.headers);
      if (sizeOnly) headers.set('Range', 'bytes=0-');
      const range = headers.get('Range');
      if (!range) throw new Error('This book requires byte-range support');
      const request = (owner: AbortSignal) => fetchRange(url, owner, { ...init, method: 'GET', headers });
      const probe = sizeOnly || probing;
      lifetime.throwIfAborted();
      const response = await (probe ? probeLength(request, lifetime) : request(lifetime)).catch(error => {
        if (error instanceof InvalidLibraryAsset) changed.abort(error);
        throw error;
      });
      // Some original-file endpoints ignore Range. PDF.js can consume that
      // same complete response without reissuing the signed request.
      if (probing && book.format === 'pdf' && response.status === 200) {
        if (response.headers.has('Content-Range') || !singleMediaContentType(response.headers.get('Content-Type'))) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error('Invalid book range');
        }
        throw new BookRangeUnavailable(response);
      }
      probing = false;
      // With separate size and end-record requests, zip.js uses only the
      // headers of the initial one-byte probe. Release its body on native too.
      if (probe || response.status !== 206) void response.body?.cancel().catch(() => undefined);
      if (response.status !== 206) {
        const error = response.status === 200 ? new Error('The server did not return a book range')
          : new Error('Book range request failed with HTTP ' + response.status);
        // A whole representation after a successful probe, a lost grant, or
        // a rejected range cannot be combined with an old directory. Keep
        // transient server failures retryable on the same reader.
        if (response.ok || [401, 403, 404, 410, 412, 416].includes(response.status)) changed.abort(error);
        throw error;
      }
      try {
        lifetime.throwIfAborted();
        const { size, count } = bookRangeSize(response, range, sizeOnly);
        // zip.js compares validators when present on both responses. Also
        // reject a lost validator and invalidate cached entries on change.
        const tag = response.headers.get('ETag');
        const date = response.headers.get('Last-Modified');
        if ((version && tag !== version) || (modified && date !== modified) ||
          (total !== undefined && size !== undefined && size !== total)) {
          throw new Error('Book changed during range read');
        }
        version ??= tag;
        modified ??= date;
        total ??= size;
        if (probe) return response;
        const body = checkedBody(response, lifetime, count, count, undefined, changed);
        const init = { status: 206, headers: response.headers };
        return book.rangeResponse?.(body, init) ?? new Response(body, init);
      } catch (error) {
        // A malformed interval can belong to a replacement. Retire this
        // reader's cached archive tail as well as the offending request.
        changed.abort(error);
        if (!probe) void response.body?.cancel().catch(() => undefined);
        throw error;
      }
    },
  });
}

export async function openBookZip(book: ReaderBook, signal: AbortSignal) {
  const zip = new ZipReader(bookHttpReader(book, signal), { useWebWorkers: false });
  const entries = new Map<string, FileEntry>();
  try {
    let count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      signal.throwIfAborted();
      if (++count > maxEntries) throw new Error('Too many archive entries');
      if (entry.directory) continue;
      const name = entry.filename;
      if (name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || entries.has(name)) throw new Error('Invalid archive paths');
      entries.set(name, entry);
    }
    return { entries, close: () => zip.close() };
  } catch (error) {
    await zip.close();
    throw error;
  }
}

export async function solidBookFile(book: ReaderBook, signal: AbortSignal, report?: ReportPhase) {
  signal.throwIfAborted();
  if (book.bytes) {
    if (book.bytes.size > maxArchiveBytes) throw Error('archive-limit');
    if (!book.bytes.size) throw Error('Empty book');
    if (book.bytes instanceof Blob) return new File([book.bytes], 'book.' + book.format);
    const file = new FileReader(book.bytes, signal);
    const parts: BlobPart[] = [];
    for (let offset = 0; offset < file.size; offset += 1048576) {
      const data = await file.readUint8Array(offset, 1048576);
      parts.push(data);
      report?.({ stage: 'loading', done: offset + data.length, total: file.size });
    }
    return new File(parts, 'book.' + book.format);
  }
  const response = await (book.fetchFile ?? fetchBook)(book.url, signal);
  const reader = completeBookBody(response, signal, report).getReader();
  const chunks: BlobPart[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value as Uint8Array<ArrayBuffer>);
    }
    signal.throwIfAborted();
    return new File(chunks, 'book.' + book.format);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
