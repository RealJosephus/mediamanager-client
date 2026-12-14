import { readingLanguage, type ReadingDirection } from '@mediamanager/app-state/reading';
import { DOMParser, type Element, type Node } from '@xmldom/xmldom';

type Entry = { uncompressedSize: number };
export interface SpineItem { path: string; type: string; start: number; end: number }
export interface EpubRun { anchor?: string; text?: string; bold?: boolean; italic?: boolean; heading?: number; image?: string; language?: string }
type ReadText = (path: string) => Promise<string>;
const xml = (text: string, type: 'application/xml' | 'application/xhtml+xml' | 'text/html' | 'image/svg+xml' = 'application/xml') => new DOMParser({ onError(level, message) {
  if (level !== 'warning') throw new Error(message);
} }).parseFromString(text, type);

/** EPUB hrefs are URLs relative to the containing OPF/XHTML file. Only archive members may be read. */
export function memberPath(base: string, href: string) {
  if (!href || /^[a-z][a-z\d+.-]*:|^[/\\]|\\/i.test(href)) return;
  const parts = base.split('/').slice(0, -1);
  for (const encoded of href.split(/[?#]/, 1)[0]!.split('/')) {
    const part = decodeURIComponent(encoded);
    if (/[/\\\x00]/.test(part)) return;
    if (part === '..') { if (!parts.length) return; parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

export interface PublicationChapter { section: number; label: string; depth: number; fragment?: string }
export interface Publication { spine: SpineItem[]; toc: PublicationChapter[]; direction?: ReadingDirection; language?: string }

export async function epubSpine(entries: ReadonlyMap<string, Entry>, read: ReadText) {
  return (await epubPublication(entries, read)).spine;
}

export async function epubPublication(entries: ReadonlyMap<string, Entry>, read: ReadText): Promise<Publication> {
  const container = xml(await read('META-INF/container.xml'));
  const roots = Array.from(container.getElementsByTagNameNS('*', 'rootfile'));
  const opf = (roots.find(root => root.getAttribute('media-type') === 'application/oebps-package+xml') ?? roots[0])?.getAttribute('full-path');
  if (!opf || !entries.has(opf)) throw new Error('Missing EPUB package');
  const doc = xml(await read(opf));
  const metadata = doc.getElementsByTagNameNS('*', 'metadata').item(0);
  let language: string | undefined;
  for (const entry of Array.from(metadata?.getElementsByTagNameNS('*', 'language') ?? [])) {
    language = readingLanguage(entry.textContent);
    if (language) break;
  }
  const items = new Map(Array.from(doc.getElementsByTagNameNS('*', 'item'), item => [item.getAttribute('id'), item]));
  const spine: SpineItem[] = [];
  let total = 0;
  for (const ref of Array.from(doc.getElementsByTagNameNS('*', 'itemref'))) {
    if (ref.getAttribute('linear') === 'no') continue;
    const item = items.get(ref.getAttribute('idref'));
    const path = memberPath(opf, item?.getAttribute('href') ?? '');
    const entry = path && entries.get(path);
    if (!path || !entry) throw new Error('Missing EPUB spine item');
    const start = total;
    total += Math.max(1, entry.uncompressedSize);
    spine.push({ path, type: item!.getAttribute('media-type') ?? '', start, end: total });
  }
  if (!spine.length) throw new Error('Empty EPUB');
  const order = doc.getElementsByTagNameNS('*', 'spine').item(0)?.getAttribute('page-progression-direction');
  const direction = order === 'rtl' || order === 'ltr' ? order : undefined;
  const toc: PublicationChapter[] = [];
  const sections = new Map(spine.map((item, index) => [item.path, index]));
  const nav = [...items.values()].find(item => item.getAttribute('properties')?.split(/\s+/).includes('nav'));
  const ncx = items.get(doc.getElementsByTagNameNS('*', 'spine').item(0)?.getAttribute('toc') ?? '') ??
    [...items.values()].find(item => item.getAttribute('media-type') === 'application/x-dtbncx+xml');
  for (const source of [nav, ncx]) {
    if (!source || toc.length) continue;
    try {
      const file = memberPath(opf, source.getAttribute('href') ?? '');
      if (!file || !entries.has(file)) continue;
      const navigation = xml(await read(file), source === nav ? 'application/xhtml+xml' : 'application/xml');
      const root = source === nav ? Array.from(navigation.getElementsByTagNameNS('*', 'nav')).find(node =>
        (node.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || node.getAttribute('epub:type'))?.split(/\s+/).includes('toc') ||
        node.getAttribute('role') === 'doc-toc') : navigation.getElementsByTagNameNS('*', 'navMap').item(0);
      if (!root) continue;
      const links = Array.from(root.getElementsByTagNameNS('*', source === nav ? 'a' : 'navPoint'));
      for (const link of links) {
        const href = source === nav ? link.getAttribute('href') :
          link.getElementsByTagNameNS('*', 'content').item(0)?.getAttribute('src');
        const label = (source === nav ? link : link.getElementsByTagNameNS('*', 'navLabel').item(0))?.textContent?.trim().replace(/\s+/g, ' ');
        if (!href || !label) continue;
        let section: number | undefined, fragment: string | undefined;
        try {
          const path = href.startsWith('#') ? file : memberPath(file, href);
          if (!path) continue;
          section = sections.get(path);
          fragment = decodeURIComponent(href.split('#')[1] ?? '') || undefined;
        } catch { continue; }
        if (section === undefined) continue;
        let depth = source === nav ? -1 : 0;
        for (let node = link.parentNode; node && node !== root; node = node.parentNode) {
          if ((node as Element).localName === (source === nav ? 'ol' : 'navPoint')) depth++;
        }
        toc.push({ section, fragment, depth: Math.max(0, depth), label });
      }
    } catch { /* A missing or malformed optional navigation file can fall back to the spine. */ }
  }
  if (!toc.length) spine.forEach(({ path }, section) => toc.push({ section, label: path, depth: 0 }));
  return { direction, language, toc, spine: spine.map(item => ({ ...item, start: item.start / total, end: item.end / total })) };
}

function elementLanguage(element: Element | null) {
  return readingLanguage(element?.getAttribute('xml:lang')) ?? readingLanguage(element?.getAttribute('lang'));
}

// Native text layout consumes only text and local image references. No book-supplied
// markup is executed or passed to an HTML view.
export function epubRuns(path: string, markup: string, type = 'application/xhtml+xml', language?: string): EpubRun[] {
  const doc = xml(markup, type === 'text/html' || type === 'image/svg+xml' ? type : 'application/xhtml+xml');
  const body = doc.getElementsByTagNameNS('*', 'body').item(0) ?? doc.documentElement;
  const runs: EpubRun[] = [];
  const skip = new Set(['head', 'script', 'style', 'iframe', 'object', 'embed', 'form', 'audio', 'video', 'noscript', 'foreignobject']);
  const blocks = new Set(['p', 'div', 'section', 'article', 'li', 'blockquote', 'tr', 'pre', 'figcaption', 'dt', 'dd']);
  let lineStart = true;
  function newline() {
    if (!lineStart) { runs.push({ text: '\n' }); lineStart = true; }
  }
  function visit(node: Node, style: EpubRun, pre: boolean, depth: number) {
    if (depth > 128 || runs.length > 100_000) throw new Error('EPUB chapter is too complex');
    if (node.nodeType === 3 || node.nodeType === 4) {
      let text = node.nodeValue ?? '';
      if (!pre) text = text.replace(/[\t\n\r ]+/g, ' ');
      if (lineStart && !pre) text = text.trimStart();
      if (text) { runs.push({ ...style, text }); lineStart = text.endsWith('\n'); }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element, tag = (el.localName ?? el.tagName).toLowerCase();
    if (skip.has(tag) || el.hasAttribute('hidden')) return;
    const next = { ...style };
    const local = elementLanguage(el);
    if (local) next.language = local;
    const anchor = el.getAttribute('id') || (tag === 'a' ? el.getAttribute('name') : undefined);
    if (anchor) runs.push({ anchor });
    if (tag === 'img' || tag === 'image') {
      const source = el.getAttribute('src') || el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      const image = memberPath(path, source ?? '');
      if (image) { runs.push({ image }); lineStart = true; }
      else if (el.getAttribute('alt')) runs.push({ ...next, text: el.getAttribute('alt')! });
      return;
    }
    if (tag === 'br') { runs.push({ text: '\n' }); lineStart = true; return; }
    const heading = /^h([1-6])$/.exec(tag);
    const block = blocks.has(tag) || !!heading;
    if (block) newline();
    if (heading) { next.heading = Number(heading[1]); next.bold = true; }
    if (tag === 'strong' || tag === 'b') next.bold = true;
    if (tag === 'em' || tag === 'i') next.italic = true;
    if (tag === 'li') { runs.push({ text: '• ' }); lineStart = false; }
    for (let child = el.firstChild; child; child = child.nextSibling) visit(child, next, pre || tag === 'pre', depth + 1);
    if (block) newline();
  }
  const inherited = elementLanguage(doc.documentElement) ?? readingLanguage(language);
  if (body) visit(body, inherited ? { language: inherited } : {}, false, 0);
  return runs;
}

export function resumeSection(spine: SpineItem[], position: number) {
  const index = spine.findIndex(item => position < item.end);
  return index < 0 ? spine.length - 1 : index;
}
export function sectionPage(item: SpineItem, fraction: number, count: number) {
  return Math.min(count - 1, Math.max(0, Math.floor((fraction - item.start) / (item.end - item.start) * count)));
}
