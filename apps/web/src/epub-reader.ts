import { epubPagePosition, readingColors, type ReadingTheme } from '@mediamanager/app-state/reading';
import { BlobWriter, TextWriter } from '@zip.js/zip.js/external';
import DOMPurify from 'dompurify';
import { EPUB } from 'foliate-js/epub.js';
import { maxPageBytes, openBookZip, type ReaderBook } from './book-reader-io';

const maxTextBytes = 16 * 1024 * 1024;
const sectionPolicy = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob:; frame-src 'none'; base-uri 'none'; form-action 'none'";
const activeTags = ['meta', 'script', 'object', 'iframe', 'embed', 'frame', 'form', 'base'];

async function safeSection(data: unknown, type: string) {
  const text = data instanceof Blob ? await data.text() : typeof data === 'string' ? data : '';
  if (type === 'image/svg+xml') {
    return DOMPurify.sanitize(text, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['script', 'foreignObject'],
      ALLOWED_URI_REGEXP: /^(?:#|blob:|data:image\/(?:png|jpeg|gif|webp);base64,)/i });
  }
  const sanitized = DOMPurify.sanitize(text, { WHOLE_DOCUMENT: true, FORBID_TAGS: activeTags, FORBID_ATTR: ['srcdoc', 'ping'] });
  const parsed = new DOMParser().parseFromString(sanitized, 'text/html');
  const head = parsed.querySelector('head');
  if (!head) throw new Error('Invalid EPUB section');
  const policy = parsed.createElementNS(head.namespaceURI, 'meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', sectionPolicy);
  head.prepend(policy);
  if (type === 'application/xhtml+xml') return new XMLSerializer().serializeToString(parsed.documentElement);
  return '<!doctype html>' + parsed.documentElement.outerHTML;
}

export async function openEpub(book: ReaderBook, surface: HTMLElement, signal: AbortSignal,
  position: (fraction: number) => void, navigate: (event: KeyboardEvent) => void, wake?: () => void) {
  let paper: ReadingTheme | undefined, hidePointer = false;
  const styles = new WeakMap<Document, HTMLStyleElement>();
  function paint(doc: Document) {
    if (!paper || !doc.head) return;
    let style = styles.get(doc);
    if (!style) {
      style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
      doc.head.append(style);
      styles.set(doc, style);
    }
    const { ink, paper: background } = readingColors(paper);
    style.textContent = 'html,body{background-color:' + background + '!important;color:' + ink + '!important}' +
      'body :where(p,div,section,span,article,blockquote,pre,li,h1,h2,h3,h4,h5,h6){color:inherit!important;background-color:transparent!important}' +
      (paper === 'dark' ? 'a:any-link{color:#90c7ff!important}' : '') +
      (hidePointer ? '*{cursor:none!important}' : '');
  }
  const archive = await openBookZip(book, signal);
  const epub = new EPUB({
    async loadText(name) {
      const file = archive.entries.get(name);
      if (!file) return null;
      if (file.uncompressedSize > maxTextBytes) throw new Error('The EPUB section is too large');
      return file.getData(new TextWriter(), { signal, checkSignature: true });
    },
    async loadBlob(name) {
      const file = archive.entries.get(name);
      if (!file) return null;
      if (file.uncompressedSize > maxPageBytes) throw new Error('The EPUB asset is too large');
      return file.getData(new BlobWriter(), { signal, checkSignature: true });
    },
    getSize: name => archive.entries.get(name)?.uncompressedSize ?? 0,
  });
  let view: import('foliate-js/view.js').View | undefined;
  const close = async () => {
    view?.close();
    view?.remove();
    epub.destroy();
    await archive.close();
  };
  try {
    await epub.init();
    epub.transformTarget.addEventListener('data', event => {
      const { detail } = event as CustomEvent<{ data: unknown; type: string }>;
      if (detail.type === 'text/html' || detail.type === 'application/xhtml+xml' || detail.type === 'image/svg+xml') {
        detail.data = Promise.resolve(detail.data).then(data => safeSection(data, detail.type));
      }
    }, { signal });
    const { View } = await import('foliate-js/view.js');
    signal.throwIfAborted();
    const reading = view = new View();
    reading.addEventListener('external-link', event => event.preventDefault(), { signal });
    reading.addEventListener('load', event => {
      const { doc } = (event as CustomEvent<{ doc: Document }>).detail;
      doc.addEventListener('keydown', navigate, { signal });
      if (wake) for (const name of ['pointermove', 'click', 'wheel', 'focusin', 'keydown']) {
        doc.addEventListener(name, wake, { passive: true, signal });
      }
      paint(doc);
    }, { signal });
    reading.addEventListener('relocate', event => {
      const { fraction, section } = (event as CustomEvent<{ fraction?: number; section?: { current: number } }>).detail;
      const { pages, page } = reading.renderer;
      // Foliate reports the far edge. Restore inside the spread that was actually visible.
      if (section && pages && page !== undefined) {
        const boundaries = reading.getSectionFractions();
        const start = boundaries[section.current], end = boundaries[section.current + 1];
        const count = Math.max(1, pages - 2);
        if (start !== undefined && end !== undefined && end > start) {
          position(epubPagePosition(start, end, Math.min(count - 1, Math.max(0, page - 1)), count));
          return;
        }
      }
      if (typeof fraction === 'number' && Number.isFinite(fraction)) position(Math.min(1, Math.max(0, fraction)));
    }, { signal });
    surface.append(reading);
    await reading.open(epub);
    if (book.position && book.position > 0) await reading.goToFraction(Math.min(1, book.position));
    else await reading.init({ showTextStart: true });
    signal.throwIfAborted();
    function appearance(theme: ReadingTheme, inactive: boolean) {
      paper = theme;
      hidePointer = inactive;
      for (const { doc } of reading.renderer.getContents()) if (doc) paint(doc);
    }
    return { view: reading, toc: epub.toc ?? [], close, appearance };
  } catch (error) {
    await close();
    throw error;
  }
}
