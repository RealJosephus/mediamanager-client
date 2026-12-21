import type { Chapter } from '@mediamanager/app-state/reading';
import { bookHttpReader, BookRangeUnavailable, completeBookBody, type ReaderBook } from './book-reader-io';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import './pdf-text-layer.css';

export interface PdfReader {
  count: number;
  readonly closed: boolean;
  outline(): Promise<Chapter[]>;
  load(index: number, container: HTMLElement, width: number, signal: AbortSignal, height?: number,
    pageColors?: { foreground: string; background: string }): Promise<void>;
  close(): Promise<void>;
}

export async function openPdf(book: ReaderBook, signal: AbortSignal, password: (wrong: boolean) => Promise<string>): Promise<PdfReader> {
  // A range failure destroys the PDF.js worker, including its cached page
  // promises. Share a fresh document on the next page or outline request.
  const lifetime = new AbortController();
  const owner = AbortSignal.any([signal, lifetime.signal]);
  const open = () => openDocument(book, owner, password);
  let document = await open();
  let reopening: Promise<void> | undefined;
  async function current() {
    owner.throwIfAborted();
    if (document.closed) {
      await (reopening ??= open().then(next => { document = next; }).finally(() => { reopening = undefined; }));
      owner.throwIfAborted();
    }
    return document;
  }
  return {
    get count() { return document.count; },
    get closed() { return document.closed; },
    async outline() { return (await current()).outline(); },
    async load(...args) { return (await current()).load(...args); },
    async close() {
      lifetime.abort();
      await reopening?.catch(() => undefined);
      await document.close();
    },
  };
}

async function openDocument(book: ReaderBook, signal: AbortSignal, password: (wrong: boolean) => Promise<string>): Promise<PdfReader> {
  signal.throwIfAborted();
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('readers/pdf/pdf.worker.mjs', document.baseURI).href;
  }
  const assets = (name: string) => new URL('readers/pdf/' + name + '/', document.baseURI).href;
  const lifetime = new AbortController();
  const readSignal = AbortSignal.any([signal, lifetime.signal]);
  const failed = Promise.withResolvers<never>();
  // Apply the same file identity, cancellation and range checks on every origin.
  const bytes = bookHttpReader(book, readSignal);
  let range, data;
  try {
    await bytes.init?.();
    const transport = new pdfjs.PDFDataRangeTransport(bytes.size, null, true);
    transport.abort = () => lifetime.abort();
    transport.requestDataRange = (begin, end) => {
      void Promise.resolve(bytes.readUint8Array(begin, end - begin)).then(chunk => {
        if (!readSignal.aborted) transport.onDataRange(begin, chunk);
      }).catch(error => { if (!readSignal.aborted) fail(error); });
    };
    range = transport;
  } catch (error) {
    if (!(error instanceof BookRangeUnavailable)) throw error;
    const body = completeBookBody(error.response, readSignal, undefined, Number.MAX_SAFE_INTEGER);
    data = new Uint8Array(await new Response(body).arrayBuffer());
    readSignal.throwIfAborted();
  }
  const options = { data, range, isEvalSupported: false, rangeChunkSize: 64 * 1024,
    disableAutoFetch: true, disableStream: true, enableXfa: false, cMapPacked: true, cMapUrl: assets('cmaps'),
    standardFontDataUrl: assets('standard_fonts'), wasmUrl: assets('wasm'), iccUrl: assets('iccs'),
  };
  const task: PDFDocumentLoadingTask = pdfjs.getDocument(options);
  let closing: Promise<void> | undefined;
  const close = () => {
    signal.removeEventListener('abort', abort);
    lifetime.abort();
    return closing ??= task.destroy();
  };
  function fail(error: unknown) { failed.reject(error); void close().catch(() => undefined); }
  function abort() { fail(signal.reason); }
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  task.onPassword = (provide: (password: string) => void, reason: number) => {
    void password(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD).then(provide, abort);
  };
  let documentSource: PDFDocumentProxy;
  try { documentSource = await Promise.race([task.promise, failed.promise]); signal.throwIfAborted(); }
  catch (error) { await close().catch(() => {}); throw error; }
  return {
    get closed() { return readSignal.aborted; },
    count: documentSource.numPages,
    async outline() {
      const entries: Chapter[] = [];
      const outline = await Promise.race([documentSource.getOutline(), failed.promise]);
      async function visit(items: typeof outline, depth: number) {
        for (const item of items ?? []) {
          readSignal.throwIfAborted();
          try {
            const dest = typeof item.dest === 'string' ? await documentSource.getDestination(item.dest) : item.dest;
            const first = Array.isArray(dest) ? dest[0] : undefined;
            const page = typeof first === 'number' ? first : first && await documentSource.getPageIndex(first);
            if (item.title && Number.isSafeInteger(page) && page >= 0 && page < documentSource.numPages) {
              entries.push({ label: item.title, target: page, depth });
            }
          } catch { /* Skip malformed or external destinations while retaining valid child bookmarks. */ }
          if (item.items?.length) await visit(item.items, depth + 1);
        }
      }
      await Promise.race([visit(outline, 0), failed.promise]);
      return entries;
    },
    async load(index, container, available, localSignal, height = Infinity, pageColors) {
      localSignal.throwIfAborted();
      const page = await Promise.race([documentSource.getPage(index + 1), failed.promise]);
      localSignal.throwIfAborted();
      const initial = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(available / initial.width, height / initial.height) });
      const ratio = Math.min(window.devicePixelRatio || 1, 4096 / Math.max(viewport.height, viewport.width));
      const paper = document.createElement('div'), canvas = document.createElement('canvas'), text = document.createElement('div');
      paper.className = 'reader-pdf-page';
      text.className = 'reader-text-layer';
      paper.style.width = viewport.width + 'px';
      paper.style.height = viewport.height + 'px';
      paper.style.setProperty('--scale-factor', String(viewport.scale));
      paper.style.setProperty('--user-unit', String(page.userUnit));
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      paper.append(canvas, text);
      let render: RenderTask | undefined;
      const textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
      function cancel() { render?.cancel(); textLayer.cancel(); }
      localSignal.addEventListener('abort', cancel, { once: true });
      try {
        render = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
        await Promise.race([Promise.all([render.promise, textLayer.render()]), failed.promise]);
        localSignal.throwIfAborted();
        if (pageColors) await recolorPage(canvas, pageColors, localSignal);
        container.replaceChildren(paper);
      } finally {
        localSignal.removeEventListener('abort', cancel);
        cancel();
        page.cleanup();
      }
    },
    close,
  };
}

// Canvas SVG filters are unavailable on several embedded engines. Repaint in
// strips so the same paper and ink endpoints apply without an extra full bitmap.
async function recolorPage(canvas: HTMLCanvasElement, { foreground, background }: {
  foreground: string; background: string;
}, signal: AbortSignal) {
  const context = canvas.getContext('2d')!;
  const rgb = (color: string) => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  const ink = rgb(foreground), paper = rgb(background);
  const values = Uint8ClampedArray.from({ length: 256 * 3 }, (_, i) =>
    ink[i % 3]! + (paper[i % 3]! - ink[i % 3]!) * Math.floor(i / 3) / 255);
  let frame = performance.now();
  for (let top = 0; top < canvas.height; top += 128) {
    signal.throwIfAborted();
    const strip = context.getImageData(0, top, canvas.width, Math.min(128, canvas.height - top));
    const pixels = strip.data;
    for (let i = 0; i < pixels.length; i += 4) {
      const offset = ((54 * pixels[i]! + 183 * pixels[i + 1]! + 19 * pixels[i + 2]!) >> 8) * 3;
      pixels[i] = values[offset]!;
      pixels[i + 1] = values[offset + 1]!;
      pixels[i + 2] = values[offset + 2]!;
    }
    context.putImageData(strip, 0, top);
    if (performance.now() - frame > 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      frame = performance.now();
    }
  }
}
