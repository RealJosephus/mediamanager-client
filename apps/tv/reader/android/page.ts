import { readingColors, type ReadingTheme } from '@mediamanager/app-state/reading';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';
import { fetchBook, type ReaderBook } from '../../../web/src/book-reader-io';
import { openComic } from '../../../web/src/comic-reader';
import { openEpub } from '../../../web/src/epub-reader';
import { openPdf } from '../../../web/src/pdf-reader';
import { epubPagePosition, type ReaderEvent } from '../session';

declare global {
  interface Window {
    BookEvents: { send(json: string): void };
    tvBook: { start(format: SourceBookManifest['format'], position: number, paper?: ReadingTheme): void; paper(theme: ReadingTheme): void; turn(direction: number): void; unlock(value: string): void };
  }
}
const host = document.querySelector('main')!;
const controller = new AbortController();
const { signal } = controller;
let turn: ((direction: number) => Promise<void>) | undefined;
let unlock: ((value: string) => void) | undefined;
let release: (() => void | Promise<void>) | undefined;
let imageUrl: string | undefined;
let busy = false;
let theme: ReadingTheme = 'light';
let repaint: (() => Promise<void>) | undefined;
function send(value: ReaderEvent) { if (!signal.aborted) window.BookEvents.send(JSON.stringify(value)); }
async function run(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  try { await work(); } catch { send({ kind: 'error' }); } finally { busy = false; }
}
async function open(format: SourceBookManifest['format'], position: number) {
  // Only the native request handler knows the signed file URL.
  const book: ReaderBook = { id: 'book', title: '', format, position, durationKnown: true, url: new URL('/book', location.href).href,
    fetchRange(url, signal, init) {
      // WebView seeks Range offsets on intercepted InputStreams. The native bridge
      // already returns precisely those bytes, so it alone issues the HTTP Range.
      const headers = new Headers(init?.headers);
      const range = headers.get('Range');
      if (!range) throw new Error('Missing book range');
      headers.delete('Range');
      headers.set('X-Reader-Range', range);
      return fetchBook(url, signal, { ...init, headers });
    } };
  if (format === 'epub') {
    host.className = 'epub';
    const epub = await openEpub(book, host, signal, () => {}, () => {});
    release = epub.close;
    const view = epub.view as typeof epub.view & {
      getSectionFractions(): number[];
      lastLocation?: { section: { current: number }; range?: Range };
      renderer: { page?: number; pages?: number; atStart?: boolean; atEnd?: boolean; getContents(): { doc?: Document }[] };
    };
    async function visible() {
      const { renderer } = view;
      // The iframe load resolves before Foliate's ResizeObservers finish sizing
      // its columns. Report only the location of the laid-out, painted spread.
      await Promise.all(renderer.getContents().map(({ doc }) => doc?.fonts.ready));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      signal.throwIfAborted();
      const section = view.lastLocation?.section.current;
      if (section === undefined) throw new Error('Missing EPUB location');
      const starts = view.getSectionFractions();
      const start = starts[section]!, end = starts[section + 1]!;
      // Foliate's relocate fraction describes the end of the visible spread.
      const pages = Math.max(1, (renderer.pages ?? 3) - 2);
      const page = Math.min(pages - 1, Math.max(0, (renderer.page ?? 1) - 1));
      const fraction = epubPagePosition(start, end, page, pages);
      send({ kind: 'page', excerpt: view.lastLocation?.range?.toString().trim().replace(/\s+/gu, ' ').slice(0, 160),
        location: { fraction, previous: !(renderer.atStart ?? section === 0),
        next: !(renderer.atEnd ?? section === starts.length - 2) } });
    }
    repaint = async () => {
      host.style.background = readingColors(theme).paper;
      epub.appearance(theme, false);
      await visible();
    };
    epub.appearance(theme, false);
    host.style.background = readingColors(theme).paper;
    turn = async direction => { if (direction > 0) await view.next(); else await view.prev(); await visible(); };
    await visible();
    return;
  }
  const pdf = format === 'pdf' ? await openPdf(book, signal, wrong => new Promise(resolve => {
    unlock = resolve; send({ kind: 'password', wrong });
  })) : undefined;
  const comic = pdf ? undefined : await openComic(book, signal);
  const count = pdf?.count ?? comic!.count;
  release = () => pdf ? pdf.close() : comic!.close();
  if (!count) throw new Error('Empty book');
  let page = Math.min(count - 1, Math.max(0, Math.floor(position)));
  let ahead: { index: number; read: Promise<Blob>; cancel: AbortController } | undefined;
  async function show(index: number, direction = 1) {
    if (pdf) {
      const { paper, ink } = readingColors(theme);
      host.style.background = paper;
      await pdf.load(index, host, host.clientWidth, signal, host.clientHeight,
        theme === 'light' ? undefined : { foreground: ink, background: paper });
    }
    else {
      if (ahead && ahead.index !== index) { ahead.cancel.abort(); ahead = undefined; }
      const read = ahead?.read ?? comic!.load(index, signal);
      ahead = undefined;
      const blob = await read;
      const url = URL.createObjectURL(blob);
      try {
        const image = new Image();
        image.alt = `Page ${index + 1}`; image.src = url;
        await image.decode(); signal.throwIfAborted();
        // Small pages should use the reading surface too.
        image.style.width = '100%'; image.style.height = '100%';
        host.replaceChildren(image);
      } catch (error) { URL.revokeObjectURL(url); throw error; }
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = url;
      const neighbor = index + direction;
      if (neighbor >= 0 && neighbor < count) {
        const cancel = new AbortController();
        const read = comic!.load(neighbor, AbortSignal.any([signal, cancel.signal]));
        ahead = { index: neighbor, read, cancel };
        void read.catch(() => { if (ahead?.read === read) ahead = undefined; });
      }
    }
    page = index;
    const excerpt = pdf ? host.textContent?.trim().replace(/\s+/gu, ' ').slice(0, 160) : undefined;
    send({ kind: 'page', location: { page, count }, excerpt });
  }
  if (pdf) repaint = () => show(page);
  turn = direction => show(Math.max(0, Math.min(count - 1, page + direction)), direction);
  await show(page);
}
window.tvBook = {
  start(format, position, paper) { theme = paper ?? 'light'; void run(() => open(format, position)); },
  paper(next) { if (repaint) void run(async () => { theme = next; await repaint!(); }); },
  turn(direction) { if (turn) void run(() => turn!(direction)); },
  unlock(value) { unlock?.(value); unlock = undefined; },
};
window.addEventListener('pagehide', () => {
  controller.abort();
  void release?.();
  if (imageUrl) URL.revokeObjectURL(imageUrl);
}, { once: true });
