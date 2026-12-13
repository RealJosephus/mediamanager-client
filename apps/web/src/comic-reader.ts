import { BlobWriter } from '@zip.js/zip.js/external';
import { proxy, wrap } from 'comlink';
import { comicChapters, type Chapter } from '@mediamanager/app-state/reading';
import { comicPageType, comparePageNames, maxPageBytes, openBookZip, solidBookFile, type ReaderBook, type ReportPhase } from './book-reader-io';

export interface ComicReader {
  count: number;
  toc: Chapter[];
  load(index: number, signal: AbortSignal): Promise<Blob>;
  close(): void | Promise<void>;
}

interface ArchiveEntry { path: string; type: string; size: number }
interface ArchiveWorker {
  open(file: File, complete: () => void): void;
  listFiles(): ArchiveEntry[];
  extractSingleFile(path: string): { fileData: ArrayBuffer | Uint8Array<ArrayBuffer> } | undefined;
}

async function openSolidComic(book: ReaderBook, signal: AbortSignal, report?: ReportPhase): Promise<ComicReader> {
  const file = await solidBookFile(book, signal, report);
  report?.({ stage: 'unpacking' });
  signal.throwIfAborted();
  const worker = new Worker(new URL('readers/archive/worker-bundle.js', document.baseURI), { type: 'module' });
  const failed = new AbortController();
  const lifetime = AbortSignal.any([signal, failed.signal]);
  function dispose() { worker.terminate(); }
  lifetime.addEventListener('abort', dispose, { once: true });
  worker.addEventListener('error', () => failed.abort(new Error('Cannot read this archive')), { once: true });
  const Wire = wrap<new (ready: () => void) => ArchiveWorker>(worker);
  function bounded<T>(result: Promise<T>, localSignal: AbortSignal = lifetime) {
    const operationSignal = AbortSignal.any([lifetime, localSignal, AbortSignal.timeout(60000)]);
    operationSignal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(operationSignal.reason);
      operationSignal.addEventListener('abort', abort, { once: true });
      void result.then(resolve, reject).finally(() => operationSignal.removeEventListener('abort', abort));
    });
  }
  try {
    let ready!: () => void;
    const initializing = new Promise<void>(resolve => { ready = resolve; });
    const remote = await bounded(new Wire(proxy(ready)));
    await bounded(initializing);
    await bounded(new Promise<void>((resolve, reject) => { void remote.open(file, proxy(resolve)).catch(reject); }));
    const seen = new Set<string>();
    const listing = await bounded(remote.listFiles());
    if (listing.length > 65_536) throw new Error('Too many archive entries');
    const pages = listing.filter(entry => {
      if (entry.type !== 'FILE' || !comicPageType(entry.path)) return false;
      if (seen.has(entry.path) || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.path.split(/[\\/]/u).includes('..')) {
        throw new Error('Invalid archive entry');
      }
      seen.add(entry.path);
      return true;
    }).sort((a, b) => comparePageNames(a.path, b.path));
    return {
      count: pages.length, toc: comicChapters(pages.map(page => page.path)),
      async load(index, localSignal) {
        const page = pages[index];
        if (!page || page.size > maxPageBytes) throw new Error('Invalid comic page');
        const extracted = await bounded(remote.extractSingleFile(page.path), localSignal);
        if (extracted?.fileData?.byteLength !== page.size) throw new Error('Cannot read this comic page');
        return new Blob([extracted.fileData], { type: comicPageType(page.path) });
      },
      close: dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function openComic(book: ReaderBook, signal: AbortSignal, report?: ReportPhase): Promise<ComicReader> {
  if (book.format !== 'cbz') return openSolidComic(book, signal, report);
  report?.({ stage: 'unpacking' });
  const archive = await openBookZip(book, signal);
  const pages = [...archive.entries.values()].filter(item => comicPageType(item.filename))
    .sort((a, b) => comparePageNames(a.filename, b.filename));
  return {
    count: pages.length, toc: comicChapters(pages.map(page => page.filename)),
    async load(index, localSignal) {
      const page = pages[index];
      if (!page || page.uncompressedSize > maxPageBytes) throw new Error('Invalid comic page');
      return page.getData(new BlobWriter(comicPageType(page.filename)), { signal: AbortSignal.any([signal, localSignal]), checkSignature: true });
    },
    close: archive.close,
  };
}
