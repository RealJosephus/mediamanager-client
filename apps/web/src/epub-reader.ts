import { epubPagePosition, readingColors, readingLanguage, readDirection, type Chapter, type ReadingTheme } from '@mediamanager/app-state/reading';
import { message } from '@mediamanager/i18n';
import { readerFontStack } from '@mediamanager/design-tokens';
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
  const sanitized = DOMPurify.sanitize(text, {
    WHOLE_DOCUMENT: true, ADD_ATTR: ['xml:lang'], FORBID_TAGS: activeTags, FORBID_ATTR: ['srcdoc', 'ping'],
  });
  const parsed = new DOMParser().parseFromString(sanitized, 'text/html');
  // Normalize before Foliate applies the OPF language to an untagged chapter.
  for (const element of parsed.querySelectorAll('[lang],[xml\\:lang]')) {
    const language = readingLanguage(element.getAttribute('xml:lang')) ?? readingLanguage(element.getAttribute('lang'));
    if (language) element.setAttribute('lang', language);
    else element.removeAttribute('lang');
    element.removeAttribute('xml:lang');
  }
  const head = parsed.querySelector('head');
  if (!head) throw new Error('Invalid EPUB section');
  const policy = parsed.createElementNS(head.namespaceURI, 'meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', sectionPolicy);
  head.prepend(policy);
  if (type === 'application/xhtml+xml') return new XMLSerializer().serializeToString(parsed.documentElement);
  return '<!doctype html>' + parsed.documentElement.outerHTML;
}

// All font names come from fixed stacks. A book can only select a language,
// and its own font declarations take precedence over these defaults.
function fontRules(cjk?: string) {
  return '@layer readerDefaults{' +
    ':where(html){font-family:' + readerFontStack(cjk) + '}' +
    ':where([lang]:lang(zh)){font-family:' + readerFontStack('zh-CN') + '}' +
    ':where([lang]:lang(zh-Hant),[lang]:lang(zh-TW)){font-family:' + readerFontStack('zh-TW') + '}' +
    ':where([lang]:lang(zh-HK),[lang]:lang(zh-MO),[lang]:lang(zh-Hant-HK),[lang]:lang(zh-Hant-MO)){font-family:' + readerFontStack('zh-HK') + '}' +
    ':where([lang]:lang(ja)){font-family:' + readerFontStack('ja-JP') + '}' +
    ':where([lang]:lang(ko)){font-family:' + readerFontStack('ko-KR') + '}}';
}

export async function openEpub(book: ReaderBook, surface: HTMLElement, signal: AbortSignal,
  position: (fraction: number) => void, navigate: (event: KeyboardEvent) => void,
  initial: { paper: ReadingTheme; cjk?: string; wake?: () => void; tap?: (x: number, wasInactive: boolean) => void }) {
  const { wake, tap } = initial;
  let paper = initial.paper, hidePointer = false, fonts = fontRules(initial.cjk);
  const styles = new WeakMap<Document, HTMLElement>();
  function paint(doc: Document) {
    if (!doc.head) return;
    let style = styles.get(doc);
    if (!style) {
      style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
      doc.head.append(style);
      styles.set(doc, style);
    }
    const { ink, paper: background } = readingColors(paper);
    style.textContent = fonts + 'html,body{background-color:' + background + '!important;color:' + ink + '!important}' +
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
    const toc: Chapter[] = [];
    function collect(items: EPUB['toc'], depth = 0) {
      for (const entry of items ?? []) {
        if (entry.href && entry.label && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(entry.href)) {
          toc.push({ target: entry.href, label: entry.label, depth });
        }
        if (entry.subitems) collect(entry.subitems, depth + 1);
      }
    }
    collect(epub.toc);
    const unnamed = new Map<number, Chapter>();
    if (!toc.length) epub.sections.forEach(({ id, linear }, target) => {
      if (!id || linear === 'no') return;
      const chapter = { target, label: message('reader:chapter', { index: toc.length + 1 }) };
      toc.push(chapter);
      unnamed.set(target, chapter);
    });
    const reading = view = new View();
    reading.addEventListener('external-link', event => event.preventDefault(), { signal });
    reading.addEventListener('load', event => {
      const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail;
      // Learn titles as the reader opens sections, without fetching the entire archive for its outline.
      const chapter = unnamed.get(index);
      if (chapter) {
        const heading = doc.querySelector('h1,h2')?.textContent?.trim() || doc.title?.trim();
        if (heading && heading !== book.title && heading.length <= 200 && !/\.x?html?$/i.test(heading)) {
          chapter.label = heading.replace(/\s+/gu, ' ');
        }
      }
      doc.addEventListener('keydown', navigate, { signal });
      if (wake) for (const name of ['pointermove', 'click', 'wheel', 'focusin', 'keydown']) {
        doc.addEventListener(name, wake, { passive: true, signal });
      }
      if (tap) {
        let start: { x: number; y: number; inactive: boolean } | undefined;
        doc.addEventListener('pointerdown', event => {
          start = event.isPrimary && !event.button ? { x: event.clientX, y: event.clientY, inactive: hidePointer } : undefined;
        }, { signal });
        doc.addEventListener('pointercancel', () => { start = undefined; }, { signal });
        doc.addEventListener('click', event => {
          const down = start;
          start = undefined;
          if (!down || event.defaultPrevented || !doc.getSelection()?.isCollapsed ||
              Math.hypot(event.clientX - down.x, event.clientY - down.y) > 8 ||
              (event.target as Element)?.closest('a,button,input,textarea,select,video,audio,[contenteditable]')) return;
          const frame = doc.defaultView?.frameElement;
          if (frame) tap(frame.getBoundingClientRect().left + event.clientX * frame.getBoundingClientRect().width / frame.clientWidth, down.inactive);
        }, { signal });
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
    function appearance(theme: ReadingTheme, inactive: boolean, cjk?: string) {
      paper = theme;
      fonts = fontRules(cjk);
      hidePointer = inactive;
      for (const { doc } of reading.renderer.getContents()) if (doc) paint(doc);
    }
    return { view: reading, toc, direction: readDirection(epub.dir), close, appearance };
  } catch (error) {
    await close();
    throw error;
  }
}
