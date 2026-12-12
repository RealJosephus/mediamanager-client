import { readingColors, type ReadingTheme } from '@mediamanager/app-state/reading';
import type { LibraryBook } from '@mediamanager/app-state/library';
import { Uint8ArrayWriter } from '@zip.js/zip.js';
import { requireNativeModule } from 'expo';
import { Directory, File } from 'expo-file-system';
import { comicPageType, comparePageNames, fetchBook, maxPageBytes, openBookZip } from '../../web/src/book-reader-io';
import { epubRuns, epubSpine, resumeSection, sectionPage, type EpubRun, type SpineItem } from './epub';
import { epubPagePosition, type Location, type ReaderEvent } from './session';

type Frame = { uri: string; text: string };
export type VisiblePage = Frame & { location: Location };
interface BookDocument {
  directory: string;
  openPDF(url: string): Promise<number>;
  openLocalPDF(): Promise<number>;
  unlock(password: string): Promise<number>;
  unpack(): Promise<{ name: string; file: string }[]>;
  paginate(runs: string): Promise<number>;
  render(index: number, image: string | null, paper: string | null, ink: string | null): Promise<Frame>;
  cancel(): void;
  release(): void;
}
const files = requireNativeModule<{ Document: new (width: number, height: number) => BookDocument }>('TVBookFiles');
type Zip = Awaited<ReturnType<typeof openBookZip>>;

async function downloadDocument(url: string, file: File, signal: AbortSignal) {
  const maxBytes = 256 * 1024 * 1024;
  const response = await fetchBook(url, signal);
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Cannot open this archive');
  }
  file.create();
  let total = 0;
  await response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error('Archive too large');
      controller.enqueue(chunk);
    },
  })).pipeTo(file.writableStream(), { signal });
}

export function appleBook(book: LibraryBook, width: number, height: number, initialPaper: ReadingTheme, display: (page: VisiblePage) => void, event: (value: ReaderEvent) => void) {
  const doc = new files.Document(width, height), dir = new Directory(doc.directory);
  const controller = new AbortController(), { signal } = controller;
  let zip: Zip | undefined, spine: SpineItem[] = [], chapter = -1;
  let comic: { name: string; file?: string }[] = [], count = 0, page = 0, sequence = 0;
  let chapterAssets: File[] = [], warmed: { index: number; file: Promise<File> } | undefined;
  let theme = initialPaper;
  let running: Promise<void> | undefined;

  async function extract(name: string) {
    const entry = zip?.entries.get(name);
    if (!entry || entry.uncompressedSize > maxPageBytes || entry.encrypted) throw new Error('Invalid image');
    const file = new File(dir, `asset-${++sequence}`);
    file.create();
    try { await entry.getData(file.writableStream(), { signal, checkSignature: true }); return file; }
    catch (error) { if (file.exists) file.delete(); throw error; }
  }
  async function readText(name: string) {
    const entry = zip?.entries.get(name);
    if (!entry || entry.uncompressedSize > 8 * 1024 * 1024) throw new Error('Invalid EPUB section');
    const bytes = await entry.getData(new Uint8ArrayWriter(), { signal, checkSignature: true });
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding).decode(bytes);
  }
  async function loadChapter(index: number) {
    chapterAssets.forEach(file => { if (file.exists) file.delete(); });
    chapterAssets = [];
    const item = spine[index]!;
    const runs: EpubRun[] = item.type.startsWith('image/') && item.type !== 'image/svg+xml'
      ? [{ image: item.path }] : epubRuns(item.path, await readText(item.path), item.type);
    const names = new Map<string, string>();
    let bytes = 0;
    for (const run of runs) {
      if (!run.image) continue;
      const path = run.image;
      if (!names.has(path)) {
        bytes += zip!.entries.get(path)?.uncompressedSize ?? 0;
        if (bytes > 128 * 1024 * 1024) throw new Error('EPUB chapter images too large');
        const file = await extract(path);
        names.set(path, file.name); chapterAssets.push(file);
      }
      run.image = names.get(path);
    }
    signal.throwIfAborted();
    count = await doc.paginate(JSON.stringify(runs));
    chapter = index;
  }

  async function show(index: number, direction = 1) {
    let image = comic[index]?.file;
    let raw: File | undefined;
    if (book.format === 'cbz') {
      // Discard a speculative page on direction changes. Never retain the whole ZIP.
      if (warmed && warmed.index !== index) {
        const old = await warmed.file.catch(() => undefined);
        if (old?.exists) old.delete();
        warmed = undefined;
      }
      raw = await (warmed?.file ?? extract(comic[index]!.name));
      warmed = undefined; image = raw.name;
    }
    let frame: Frame;
    const colors = theme === 'light' ? undefined : readingColors(theme);
    try { signal.throwIfAborted(); frame = await doc.render(index, image ?? null, colors?.paper ?? null, colors?.ink ?? null); }
    finally { if (raw?.exists) raw.delete(); }
    signal.throwIfAborted();
    page = index;
    const location: Location = chapter < 0 ? { page, count } : {
      fraction: epubPagePosition(spine[chapter]!.start, spine[chapter]!.end, page, count),
      previous: chapter > 0 || page > 0, next: chapter + 1 < spine.length || page + 1 < count,
    };
    display({ ...frame, location });
    if (book.format === 'cbz' && comic[index + direction]) {
      const file = extract(comic[index + direction]!.name);
      // A speculative failure does not invalidate the visible page.
      warmed = { index: index + direction, file };
      void file.catch(() => { if (warmed?.file === file) warmed = undefined; });
    }
  }
  const resume = () => show(Math.max(0, Math.min(count - 1, Math.floor(book.position ?? 0))));
  async function open() {
    if (book.format === 'pdf') {
      count = await doc.openPDF(book.url);
      if (count === -1) {
        // Core Graphics needs random access. Only a PDF server that ignored
        // the range probe gets this bounded, on-disk fallback.
        await downloadDocument(book.url, new File(dir, 'source'), signal);
        signal.throwIfAborted(); count = await doc.openLocalPDF();
      }
      if (!count) { event({ kind: 'password', wrong: false }); return; }
    } else if (book.format === 'epub' || book.format === 'cbz') {
      zip = await openBookZip(book, signal);
      if (book.format === 'epub') {
        spine = await epubSpine(zip.entries, readText);
        const fraction = Math.max(0, Math.min(1, book.position ?? 0));
        await loadChapter(resumeSection(spine, fraction));
        await show(sectionPage(spine[chapter]!, fraction, count));
        return;
      }
      comic = [...zip.entries.keys()].filter(name => comicPageType(name)).map(name => ({ name }));
    } else {
      const source = new File(dir, 'source');
      await downloadDocument(book.url, source, signal);
      signal.throwIfAborted();
      try { comic = await doc.unpack(); } finally { if (source.exists) source.delete(); }
    }
    if (book.format !== 'pdf') {
      comic.sort((a, b) => comparePageNames(a.name, b.name));
      count = comic.length;
      if (!count) throw new Error('No readable pages');
    }
    await resume();
  }
  function run(work: () => Promise<void>) {
    if (running || signal.aborted) return;
    running = work().catch(() => { if (!signal.aborted) event({ kind: 'error' }); }).finally(() => { running = undefined; });
  }
  return {
    open() { run(open); },
    paper(next: ReadingTheme) { run(async () => { theme = next; await show(page); }); },
    turn(direction: -1 | 1) {
      run(async () => {
        let next = page + direction;
        if (chapter >= 0 && (next < 0 || next >= count) && spine[chapter + direction]) {
          await loadChapter(chapter + direction);
          next = direction > 0 ? 0 : count - 1;
        }
        await show(Math.min(count - 1, Math.max(0, next)), direction);
      });
    },
    unlock(password: string) {
      run(async () => {
        count = await doc.unlock(password);
        if (!count) event({ kind: 'password', wrong: true }); else await resume();
      });
    },
    async close() {
      controller.abort(); doc.cancel();
      try { await running; await warmed?.file.catch(() => undefined); await zip?.close(); }
      finally { doc.release(); }
    },
  };
}
