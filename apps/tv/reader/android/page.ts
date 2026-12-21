import { pageSpread, readingColors, type Chapter, type ReadingDirection } from '@mediamanager/app-state/reading';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';
import { fetchBook, type ReaderBook } from '../../../web/src/book-reader-io';
import { openComic } from '../../../web/src/comic-reader';
import { openEpub } from '../../../web/src/epub-reader';
import { openPdf } from '../../../web/src/pdf-reader';
import { epubPagePosition, type ReaderEvent, type ReaderDisplay, type ReaderGo } from '../session';

declare global {
  interface Window {
    BookEvents: { send(json: string): void };
    tvBook: { start(format: SourceBookManifest['format'], position: number, display: string): void; configure(display: string): void; go(target: string): void; turn(direction: number): void; unlock(value: string): void };
  }
}
const host = document.querySelector('main')!;
const controller = new AbortController();
const { signal } = controller;
let turn: ((direction: number) => Promise<void>) | undefined;
let unlock: ((value: string) => void) | undefined;
let release: (() => void | Promise<void>) | undefined;
let imageUrls: string[] = [];
let go: ((target: ReaderGo) => Promise<void>) | undefined;
let busy = false;
let display: ReaderDisplay = { paper: 'light', paired: false };
let repaint: (() => Promise<void>) | undefined;
function send(value: ReaderEvent) { if (!signal.aborted) window.BookEvents.send(JSON.stringify(value)); }
function contents(toc: Chapter[], direction?: ReadingDirection) {
  // Destinations stay inside the document. Native UI returns only a chapter index.
  for (let i = 0; i === 0 || i < toc.length; i += 24) {
    send({ kind: 'contents', direction, append: i > 0, entries: toc.slice(i, i + 24).map(({ label, depth }, offset) => ({
      label: label.slice(0, 320), depth, target: i + offset,
    })) });
  }
}
async function run(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  try { await work(); }
  catch (reason) {
    // Error messages from a book or the network can include protected URLs.
    const message = reason instanceof Error ? reason.message : '';
    const stage = message === 'Invalid native book response' ? 'transport'
      : message === 'Invalid book range' || message === 'Incomplete book' ? 'range'
      : message === 'Book changed during range read' ? 'version'
      : message === 'Missing EPUB location' ? 'layout'
      : message === 'archive-limit' ? 'limit' : 'reader';
    send({ kind: 'error', limit: stage === 'limit', stage });
  } finally { busy = false; }
}
async function open(format: SourceBookManifest['format'], position: number) {
  // Only the native request handler knows the signed file URL.
  const book: ReaderBook = { id: 'book', title: '', format, position, durationKnown: true, url: new URL('/book', location.href).href,
    async fetchFile(url, signal, init) {
      // WebView seeks Range offsets on intercepted InputStreams. The native bridge
      // already returns precisely those bytes, so it alone issues the HTTP Range.
      const headers = new Headers(init?.headers);
      const range = headers.get('Range');
      if (range) {
        headers.delete('Range');
        headers.set('X-Reader-Range', range);
      } else if (format !== 'cbr' && format !== 'cb7' && format !== 'cbt') throw new Error('Missing book range');
      const local = await fetchBook(url, signal, { ...init, headers });
      const status = local.headers.get('X-Reader-Status');
      const allowed = range ? status === '206' || status === '200' && format === 'pdf' : status === '200';
      if (local.status !== 200 || !allowed) {
        await local.body?.cancel().catch(() => undefined);
        throw new Error('Invalid native book response');
      }
      const original = new Headers();
      for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
        const value = local.headers.get('X-Reader-' + name);
        if (value !== null) original.set(name, value);
      }
      // Reuse the body stream. The shared reader validates the source status,
      // offsets, size and version before publishing any cached archive entries.
      return new Response(local.body, { status: Number(status), headers: original });
    } };
  if (format === 'epub') {
    host.className = 'epub';
    const epub = await openEpub(book, host, signal, () => {}, () => {}, display);
    release = epub.close;
    contents(epub.toc, epub.direction);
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
    function layout() {
      const { paper, paired, direction } = display;
      host.dir = direction ?? epub.direction ?? 'ltr';
      host.style.background = readingColors(paper).paper;
      epub.appearance(paper, false, display.cjk);
      view.renderer.setAttribute('max-column-count', paired ? '2' : '1');
      view.renderer.setAttribute('max-inline-size', paired ? Math.floor(host.clientWidth / 2) + 'px' : '720px');
    }
    repaint = async () => { layout(); await visible(); };
    turn = async direction => { if (direction > 0) await view.next(); else await view.prev(); await visible(); };
    go = async target => {
      if (target.kind === 'fraction') await view.goToFraction(target.value);
      else if (target.kind === 'chapter') await view.goTo(epub.toc[target.value]!.target);
      await visible();
    };
    await repaint();
    return;
  }
  const pdf = format === 'pdf' ? await openPdf(book, signal, wrong => new Promise(resolve => {
    unlock = resolve; send({ kind: 'password', wrong });
  })) : undefined;
  const comic = pdf ? undefined : await openComic(book, signal, value => send({ kind: 'phase', value }));
  const count = pdf?.count ?? comic!.count;
  release = () => pdf ? pdf.close() : comic!.close();
  if (!count) throw new Error('Empty book');
  let page = Math.min(count - 1, Math.max(0, Math.floor(position)));
  const toc = pdf ? await pdf.outline().catch(() => [] as Chapter[]) : comic!.toc;
  contents(toc);
  let ahead: { index: number; read: Promise<Blob>; cancel: AbortController } | undefined;
  async function show(index: number, direction = 1) {
    const spread = pageSpread(index, count, display.paired);
    const { paper, ink } = readingColors(display.paper);
    const pages = document.createDocumentFragment(), urls: string[] = [];
    send({ kind: 'phase', value: { stage: 'rendering' } });
    try {
      for (const leaf of spread.pages) {
        if (pdf) {
          const container = document.createElement('div');
          container.className = 'leaf';
          await pdf.load(leaf, container, host.clientWidth / spread.pages.length, signal, host.clientHeight,
            display.paper === 'light' ? undefined : { foreground: ink, background: paper });
          pages.append(container);
        } else {
          if (ahead && ahead.index !== leaf) { ahead.cancel.abort(); ahead = undefined; }
          const read = ahead?.read ?? comic!.load(leaf, signal);
          ahead = undefined;
          const url = URL.createObjectURL(await read);
          urls.push(url);
          const image = new Image();
          image.alt = '';
          image.src = url;
          image.style.width = 100 / spread.pages.length + '%';
          await image.decode();
          pages.append(image);
        }
        signal.throwIfAborted();
      }
    } catch (reason) {
      for (const url of urls) URL.revokeObjectURL(url);
      throw reason;
    }
    host.dir = display.direction ?? 'ltr';
    host.style.background = pdf ? paper : 'black';
    host.replaceChildren(pages);
    for (const url of imageUrls) URL.revokeObjectURL(url);
    imageUrls = urls;
    const neighbor = direction > 0 ? spread.next : spread.previous;
    if (comic && neighbor !== undefined) {
      const cancel = new AbortController();
      const read = comic.load(neighbor, AbortSignal.any([signal, cancel.signal]));
      ahead = { index: neighbor, read, cancel };
      void read.catch(() => { if (ahead?.read === read) ahead = undefined; });
    }
    page = index;
    const excerpt = pdf ? host.textContent?.trim().replace(/\s+/gu, ' ').slice(0, 160) : undefined;
    send({ kind: 'page', location: { page, count }, excerpt });
  }
  repaint = () => show(page);
  turn = direction => {
    const spread = pageSpread(page, count, display.paired);
    return show((direction > 0 ? spread.next : spread.previous) ?? page, direction);
  };
  go = target => {
    const next = target.kind === 'chapter' ? toc[target.value]?.target : target.value;
    return show(typeof next === 'number' && next >= 0 && next < count ? next : page);
  };
  await show(page);
}
window.tvBook = {
  start(format, position, options) { display = JSON.parse(options); void run(() => open(format, position)); },
  configure(options) { if (repaint) void run(async () => { display = JSON.parse(options); await repaint!(); }); },
  turn(direction) { if (turn) void run(() => turn!(direction)); },
  go(target) { if (go) void run(() => go!(JSON.parse(target))); },
  unlock(value) { unlock?.(value); unlock = undefined; },
};
window.addEventListener('pagehide', () => {
  controller.abort();
  void release?.();
  for (const url of imageUrls) URL.revokeObjectURL(url);
}, { once: true });
