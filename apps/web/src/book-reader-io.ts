import { HttpReader, ZipReader, type FileEntry } from '@zip.js/zip.js/external';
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

export type ReaderBook = SourceBookManifest & { fetchRange?: typeof fetchBook };

export function bookHttpReader(book: ReaderBook, signal: AbortSignal) {
  const fetchRange = book.fetchRange ?? fetchBook;
  return new HttpReader(bookUrl(book.url), {
    maximumRangeSize: 8 * 1024 * 1024, forceRangeRequests: true,
    async fetch(url, init) {
      // zip.js requests the length separately when CORS hides Content-Range. The original-file routes
      // accept GET. Read the safelisted length of the range starting at zero and cancel its body.
      const sizeOnly = init?.method === 'HEAD';
      const headers = new Headers(init?.headers);
      if (sizeOnly) headers.set('Range', 'bytes=0-');
      const range = headers.get('Range');
      if (!range) throw new Error('This book requires byte-range support');
      const response = await fetchRange(url, signal, { ...init, method: 'GET', headers });
      if (response.status !== 206) {
        await response.body?.cancel();
        if (response.status === 200) throw new BookRangeUnavailable('The server did not return a book range');
        throw new Error('Book range request failed with HTTP ' + response.status);
      }
      const length = Number(response.headers.get('Content-Length'));
      if (sizeOnly) {
        await response.body?.cancel();
        if (!Number.isSafeInteger(length) || length < 1) throw new Error('Missing book length');
      } else if (!response.headers.get('Content-Range')) {
        const bounds = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (response.type !== 'cors' || !bounds || length !== Number(bounds[2]) - Number(bounds[1]) + 1) {
          await response.body?.cancel();
          throw new Error('Invalid book range');
        }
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

export async function solidBookFile(book: SourceBookManifest, signal: AbortSignal) {
  const maxBytes = 256 * 1024 * 1024;
  const response = await fetchBook(book.url, signal);
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > maxBytes) {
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
      if (length > maxBytes) throw new Error('This archive exceeds the supported size');
      chunks.push(part.value as Uint8Array<ArrayBuffer>);
    }
    return new File(chunks, 'book.' + book.format);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
