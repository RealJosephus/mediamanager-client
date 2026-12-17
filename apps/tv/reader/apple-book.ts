import { comicChapters, pageSpread, readingColors, type Chapter, type ReadingPhase, type ReadingDirection } from '@mediamanager/app-state/reading';
import type { LibraryBook } from '@mediamanager/app-state/library';
import { Uint8ArrayWriter } from '@zip.js/zip.js';
import { requireNativeModule } from 'expo';
import { Directory, File } from 'expo-file-system';
import { readerSources } from './reader-sources';
import { comicPageType, comparePageNames, fetchBook, maxPageBytes, openBookZip } from '../../web/src/book-reader-io';
import { epubRuns, epubPublication, resumeSection, sectionPage, type EpubRun, type PublicationChapter, type SpineItem } from './epub';
import { epubPagePosition, type Location, type ReaderEvent, type ReaderDisplay, type ReaderGo } from './session';

type Frame = { uri: string; text: string };
export type VisiblePage = { frames: Frame[]; location: Location; paired: boolean; direction: ReadingDirection };
interface BookDocument {
  directory: string;
  openPDF(url: string): Promise<number>;
  openLocalPDF(): Promise<number>;
  unlock(password: string): Promise<number>;
  unpack(): Promise<{ name: string; file: string }[]>;
  paginate(runs: string): Promise<number>;
  outline(): Promise<Chapter[]>;
  configure(paired: boolean): Promise<void>;
  pageForAnchor(anchor: string): Promise<number>;
  render(index: number, image: string | null, paper: string | null, ink: string | null, align: number): Promise<Frame>;
  cancel(): void;
  release(): void;
}
const files = requireNativeModule<{ Document: new (width: number, height: number) => BookDocument }>('TVBookFiles');
type Zip = Awaited<ReturnType<typeof openBookZip>>;

async function downloadDocument(url: string, file: File, signal: AbortSignal, report: (phase: ReadingPhase) => void) {
  const maxBytes = 256 * 1024 * 1024;
  const response = await fetchBook(url, signal);
  const length = response.headers.get('Content-Encoding') ? undefined : Number(response.headers.get('Content-Length')) || undefined;
  if (length && length > maxBytes) { await response.body?.cancel(); throw Error('archive-limit'); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Cannot open this archive');
  }
  file.create();
  let total = 0;
  await response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) throw Error('archive-limit');
      report({ stage: 'loading', done: total, total: length });
      controller.enqueue(chunk);
    },
  })).pipeTo(file.writableStream(), { signal });
}

export function appleBook(book: LibraryBook, width: number, height: number, initialDisplay: ReaderDisplay, display: (page: VisiblePage) => void, event: (value: ReaderEvent) => void) {
  const doc = new files.Document(width, height), dir = new Directory(doc.directory);
  const controller = new AbortController(), { signal } = controller;
  let zip: Zip | undefined, spine: SpineItem[] = [], chapter = -1;
  let comic: { name: string; file?: string }[] = [], count = 0, page = 0, sequence = 0;
  let chapterAssets: File[] = [];
  const originals = readerSources(index => extract(comic[index]!.name), file => { if (file.exists) file.delete(); });
  const chapterText = readerSources(index => readText(spine[index]!.path));
  let options = initialDisplay, publication: ReadingDirection | undefined;
  let publicationLanguage: string | undefined;
  let chapters: PublicationChapter[] = [], toc: Chapter[] = [];
  let lastProgress = 0;
  function report(value: ReadingPhase) {
    if (signal.aborted || value.done !== undefined && value.done !== value.total && Date.now() - lastProgress < 100) return;
    lastProgress = Date.now();
    event({ kind: 'phase', value });
  }
  async function readyPdf() {
    toc = await doc.outline();
    event({ kind: 'contents', entries: toc });
    await resume();
  }
  let running = Promise.resolve();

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
  function imageChapter(item: SpineItem) {
    return item.type.startsWith('image/') && item.type !== 'image/svg+xml';
  }
  async function loadChapter(index: number) {
    if (chapter !== index) report({ stage: 'unpacking' });
    chapterAssets.forEach(file => { if (file.exists) file.delete(); });
    chapterAssets = [];
    const item = spine[index]!;
    const runs: EpubRun[] = imageChapter(item)
      ? [{ image: item.path }] : epubRuns(item.path, await chapterText.read(index), item.type, publicationLanguage ?? options.cjk);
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
    report({ stage: 'rendering' });
    count = await doc.paginate(JSON.stringify(runs));
    chapter = index;
  }

  async function render(index: number, align: number) {
    const image = book.format === 'cbz' ? (await originals.read(index)).name : comic[index]?.file;
    const colors = options.paper === 'light' ? undefined : readingColors(options.paper);
    signal.throwIfAborted();
    const frame = await doc.render(index, image ?? null, colors?.paper ?? null, colors?.ink ?? null, align);
    signal.throwIfAborted();
    return frame;
  }
  async function show(index: number, step = 1) {
    report({ stage: 'rendering' });
    const spread = pageSpread(index, count, options.paired);
    const neighbor = step > 0 ? spread.next : spread.previous;
    originals.retain(spread.pages, neighbor);
    const frames: Frame[] = [];
    const direction = options.direction ?? publication ?? 'ltr';
    const paired = spread.pages.length === 2;
    if (chapter < 0) await doc.configure(paired);
    for (const leaf of spread.pages) {
      const align = paired ? (frames.length === 0) === (direction === 'ltr') ? 1 : -1 : 0;
      frames.push(await render(leaf, align));
    }
    page = index;
    const location: Location = chapter < 0 ? { page, count } : {
      fraction: epubPagePosition(spine[chapter]!.start, spine[chapter]!.end, page, count),
      previous: chapter > 0 || spread.previous !== undefined,
      next: chapter + 1 < spine.length || spread.next !== undefined,
    };
    display({ frames, location, direction, paired: chapter < 0 ? paired : options.paired });
    if (book.format === 'cbz' && neighbor !== undefined && comic[neighbor]) void originals.prefetch(neighbor);
    if (chapter >= 0) {
      // At a chapter boundary, prepare the next text without changing the
      // current pagination, image files, or acknowledged reading position.
      const adjacent = chapter + step, item = spine[adjacent];
      chapterText.retain([chapter], item ? adjacent : chapter - step);
      if (neighbor === undefined && item && !imageChapter(item)) void chapterText.prefetch(adjacent);
    }
  }
  const resume = () => show(Math.max(0, Math.min(count - 1, Math.floor(book.position ?? 0))));
  async function open() {
    await doc.configure(options.paired);
    if (book.format === 'pdf') {
      count = await doc.openPDF(book.url);
      if (count === -1) {
        // Core Graphics needs random access. Only a PDF server that ignored
        // the range probe gets this bounded, on-disk fallback.
        await downloadDocument(book.url, new File(dir, 'source'), signal, report);
        signal.throwIfAborted(); count = await doc.openLocalPDF();
      }
      if (!count) { event({ kind: 'password', wrong: false }); return; }
      return readyPdf();
    } else if (book.format === 'epub' || book.format === 'cbz') {
      report({ stage: 'unpacking' });
      zip = await openBookZip(book, signal);
      if (book.format === 'epub') {
        const metadata = await epubPublication(zip.entries, readText);
        spine = metadata.spine;
        chapters = metadata.toc;
        publication = metadata.direction;
        publicationLanguage = metadata.language;
        toc = chapters.map(({ label, depth }, target) => ({ label, depth, target }));
        event({ kind: 'contents', entries: toc, direction: publication });
        const fraction = Math.max(0, Math.min(1, book.position ?? 0));
        await loadChapter(resumeSection(spine, fraction));
        await show(sectionPage(spine[chapter]!, fraction, count));
        return;
      }
      comic = [...zip.entries.keys()].filter(name => comicPageType(name)).map(name => ({ name }));
    } else {
      const source = new File(dir, 'source');
      await downloadDocument(book.url, source, signal, report);
      report({ stage: 'unpacking' });
      signal.throwIfAborted();
      try { comic = await doc.unpack(); } finally { if (source.exists) source.delete(); }
    }
    comic.sort((a, b) => comparePageNames(a.name, b.name));
    count = comic.length;
    if (!count) throw new Error('No readable pages');
    toc = comicChapters(comic.map(item => item.name));
    event({ kind: 'contents', entries: toc });
    await resume();
  }
  function run(work: () => Promise<void>) {
    if (signal.aborted) return;
    // The view can acknowledge an image before the previous operation has
    // resolved. A turn accepted at that point still needs a page or error.
    running = running.then(() => {
      if (!signal.aborted) return work();
    }).catch(reason => {
      if (!signal.aborted) event({ kind: 'error', limit: reason instanceof Error && reason.message === 'archive-limit' });
    });
  }
  return {
    open() { run(open); },
    configure(next: ReaderDisplay) {
      run(async () => {
        const reflow = chapter >= 0 && (next.paired !== options.paired || next.cjk !== options.cjk);
        options = next;
        if (reflow) {
          const item = spine[chapter]!;
          const fraction = epubPagePosition(item.start, item.end, page, count);
          await doc.configure(next.paired);
          await loadChapter(chapter);
          await show(sectionPage(item, fraction, count));
        } else await show(page);
      });
    },
    go(target: ReaderGo) {
      run(async () => {
        if (chapter >= 0) {
          if (target.kind === 'fraction') {
            const section = resumeSection(spine, target.value);
            if (section !== chapter) await loadChapter(section);
            return show(sectionPage(spine[section]!, target.value, count));
          }
          const dest = chapters[target.value];
          if (!dest) throw Error('Missing chapter');
          if (dest.section !== chapter) await loadChapter(dest.section);
          return show(dest.fragment ? await doc.pageForAnchor(dest.fragment) : 0);
        }
        const index = target.kind === 'chapter' ? toc[target.value]?.target : target.value;
        if (typeof index !== 'number' || index < 0 || index >= count) throw Error('Invalid page');
        await show(index);
      });
    },
    turn(direction: -1 | 1) {
      run(async () => {
        const spread = pageSpread(page, count, options.paired);
        let next = direction > 0 ? spread.next : spread.previous;
        if (chapter >= 0 && next === undefined && spine[chapter + direction]) {
          await loadChapter(chapter + direction);
          next = direction > 0 ? 0 : count - 1;
        }
        await show(next ?? page, direction);
      });
    },
    unlock(password: string) {
      run(async () => {
        count = await doc.unlock(password);
        if (!count) event({ kind: 'password', wrong: true }); else await readyPdf();
      });
    },
    async close() {
      controller.abort(); doc.cancel();
      try { await running; await Promise.all([originals.close(), chapterText.close()]); await zip?.close(); }
      finally { doc.release(); }
    },
  };
}
