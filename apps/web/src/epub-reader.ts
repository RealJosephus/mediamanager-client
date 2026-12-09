import { BlobWriter, TextWriter } from '@zip.js/zip.js/external';
import DOMPurify from 'dompurify';
import { EPUB } from 'foliate-js/epub.js';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';
import { maxPageBytes, openBookZip } from './book-reader-io';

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

export async function openEpub(book: SourceBookManifest, surface: HTMLElement, signal: AbortSignal,
  position: (fraction: number) => void, navigate: (event: KeyboardEvent) => void) {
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
    }, { signal });
    reading.addEventListener('relocate', event => {
      const { fraction } = (event as CustomEvent<{ fraction?: number }>).detail;
      if (typeof fraction === 'number' && Number.isFinite(fraction)) position(Math.min(1, Math.max(0, fraction)));
    }, { signal });
    surface.append(reading);
    await reading.open(epub);
    if (book.position && book.position > 0) await reading.goToFraction(Math.min(1, book.position));
    else await reading.init({ showTextStart: true });
    signal.throwIfAborted();
    return { view: reading, toc: epub.toc ?? [], close };
  } catch (error) {
    await close();
    throw error;
  }
}
