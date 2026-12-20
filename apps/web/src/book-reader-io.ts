import type { BookState, ReadingPhase } from '@mediamanager/app-state/reading';
import { Reader, HttpReader, Uint8ArrayReader, ZipReader, type CreateReadableOptions, type FileEntry } from '@zip.js/zip.js/external';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';

export const maxPageBytes = 64 * 1024 * 1024;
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
  return fetch(bookUrl(url), { ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
}

export class BookRangeUnavailable extends Error {}

export interface BookBytes {
  size: number;
  read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}
export type ReaderBook = Omit<SourceBookManifest, 'url'> & BookState & { fetchRange?: typeof fetchBook } & (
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
    if (this.file instanceof Blob) return new Uint8Array(await this.file.slice(offset, offset + count).arrayBuffer());
    const data = new Uint8Array(count);
    for (let cursor = 0; cursor < count; cursor += 262144) {
      this.signal.throwIfAborted();
      const requested = Math.min(count - cursor, 262144);
      const slice = await this.file.read(offset + cursor, requested, this.signal);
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
class ArchiveHttpReader extends HttpReader {
  private tail?: Uint8Array;

  async readUint8Array(offset: number, length: number) {
    if (this.tail && offset >= this.size - this.tail.length) {
      const start = offset - (this.size - this.tail.length);
      return this.tail.slice(start, start + length);
    }
    const data = await super.readUint8Array(offset, length);
    if (data.length && data.length <= 22 + 65535 && offset + data.length === this.size) {
      // Consumers may transfer or mutate the returned array.
      this.tail = data.slice();
    }
    return data;
  }

  createReadable(options: CreateReadableOptions = {}) {
    const offset = options.offset ?? 0;
    if (this.tail && offset >= this.size - this.tail.length) {
      return new Uint8ArrayReader(this.tail).createReadable({ ...options, offset: offset - (this.size - this.tail.length) });
    }
    return super.createReadable(options);
  }
}

function validBookRange(response: Response, range: string) {
  const bounds = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!bounds) return false;
  const start = Number(bounds[1]), end = Number(bounds[2]);
  const length = response.headers.get('Content-Length');
  if (length !== null && Number(length) !== end - start + 1) return false;
  const extent = response.headers.get('Content-Range');
  if (extent === null) return response.type === 'cors' && length !== null;
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(extent.trim());
  if (!match || Number(match[1]) !== start || Number(match[2]) !== end) return false;
  return match[3] === '*' || (Number.isSafeInteger(Number(match[3])) && Number(match[3]) > end);
}

export function bookHttpReader(book: ReaderBook, signal: AbortSignal) {
  if (book.bytes) return new FileReader(book.bytes, signal);
  const fetchRange = book.fetchRange ?? fetchBook;
  const RemoteReader = book.format === 'pdf' ? HttpReader : ArchiveHttpReader;
  let probing = true;
  return new RemoteReader(bookUrl(book.url), {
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
      const response = await (probe ? probeLength(request, signal) : request(signal));
      probing = false;
      // With separate size and end-record requests, zip.js uses only the
      // headers of the initial one-byte probe. Release its body on native too.
      if (probe || response.status !== 206) void response.body?.cancel().catch(() => undefined);
      if (response.status !== 206) {
        if (response.status === 200) throw new BookRangeUnavailable('The server did not return a book range');
        throw new Error('Book range request failed with HTTP ' + response.status);
      }
      if (sizeOnly) {
        const length = Number(response.headers.get('Content-Length'));
        if (!Number.isSafeInteger(length) || length < 1) throw new Error('Missing book length');
      } else if (!validBookRange(response, range)) {
        if (!probe) void response.body?.cancel().catch(() => undefined);
        throw new Error('Invalid book range');
      }
      return response;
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
  const maxBytes = 256 * 1024 * 1024;
  if (book.bytes) {
    if (book.bytes.size > maxBytes) throw Error('archive-limit');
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
  const response = await fetchBook(book.url, signal);
  const total = response.headers.get('Content-Encoding') ? undefined : Number(response.headers.get('Content-Length')) || undefined;
  if (total && total > maxBytes) { await response.body?.cancel(); throw Error('archive-limit'); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Cannot open this archive');
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxBytes) throw Error('archive-limit');
      report?.({ stage: 'loading', done: length, total });
      chunks.push(part.value as Uint8Array<ArrayBuffer>);
    }
    return new File(chunks, 'book.' + book.format);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
