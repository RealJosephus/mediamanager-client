import { bookUrl } from './book-reader-io';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import './pdf-text-layer.css';

export interface PdfReader {
  count: number;
  load(index: number, container: HTMLElement, width: number, signal: AbortSignal, height?: number): Promise<void>;
  close(): Promise<void>;
}

export async function openPdf(book: SourceBookManifest, signal: AbortSignal, password: (wrong: boolean) => Promise<string>): Promise<PdfReader> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('readers/pdf/pdf.worker.mjs', document.baseURI).href;
  }
  const assets = (name: string) => new URL('readers/pdf/' + name + '/', document.baseURI).href;
  const options = { url: bookUrl(book.url), isEvalSupported: false, rangeChunkSize: 64 * 1024,
    disableAutoFetch: true, disableStream: true, enableXfa: false, cMapPacked: true, cMapUrl: assets('cmaps'),
    standardFontDataUrl: assets('standard_fonts'), wasmUrl: assets('wasm'), iccUrl: assets('iccs'),
  };
  const task: PDFDocumentLoadingTask = pdfjs.getDocument(options);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= task.destroy();
  function abort() { void close().catch(() => undefined); }
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  task.onPassword = (provide: (password: string) => void, reason: number) => {
    void password(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD).then(provide, abort);
  };
  let documentSource: PDFDocumentProxy;
  try { documentSource = await task.promise; signal.throwIfAborted(); }
  catch (error) { await close().catch(() => {}); throw error; }
  return {
    count: documentSource.numPages,
    async load(index, container, available, localSignal, height = Infinity) {
      const page = await documentSource.getPage(index + 1);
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
        await Promise.all([render.promise, textLayer.render()]);
        localSignal.throwIfAborted();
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
