import type { ErrorHandler, Parser } from 'imsc';
import { SaxesParser } from 'saxes';
import { documentText, type DocumentSubtitle } from './document-text.ts';

const ttml = 'http://www.w3.org/ns/ttml';
const smpte = 'http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt';
function namespace(uri: string) {
  return uri.replace(/^http:\/\/www.w3.org\/(?:2006\/10|2006\/04)\/ttaf1(?=#|$)/, ttml)
    .replace('http://www.smpte-ra.org/schemas/2052-1/2013/smpte-tt', smpte);
}

function pngResource(value: string) {
  const clean = value.replace(/[\t \r\n]/g, '');
  if (!clean || clean.length > 8 * 1024 * 1024 || !/^[a-z0-9+/]+=*$/i.test(clean)) throw Error('Invalid TTML image');
  const bytes = atob(clean);
  const number = (i: number) => bytes.charCodeAt(i) * 16777216 + bytes.charCodeAt(i + 1) * 65536
    + bytes.charCodeAt(i + 2) * 256 + bytes.charCodeAt(i + 3);
  const width = number(16), height = number(20);
  if (!bytes.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') || !width || !height || width > 4096 ||
      height > 4096 || width * height > 8294400) throw Error('Invalid TTML image dimensions');
  for (let i = 8; i < bytes.length;) {
    const length = number(i);
    if (i + 12 > bytes.length || length > bytes.length - i - 12 || bytes.slice(i + 4, i + 8) === 'acTL') {
      throw Error('Invalid TTML image content');
    }
    i += length + 12;
  }
  return 'data:image/png;base64,' + clean;
}

/** Never parse subtitle markup in the browser document. Feed only XML
 * names, attributes and text into IMSC's timing and style processor. */
export function ttmlReader() {
  const pictures = new Map<string, string>();
  let recorded: { name: string; data: string } | undefined;
  let nodes = 0, depth = 0, regions = 0, styles = 0, text = 0, paragraph = 0;
  let content = false;
  const sax = new SaxesParser({ xmlns: true });
  const reader: Parser = {
    onopentag() {}, ontext() {}, onclosetag() {},
    write(xml) { sax.write(xml); return reader; },
    close() { sax.close(); return reader; },
  };
  sax.on('doctype', () => { throw Error('DTD not supported in subtitles'); });
  sax.on('opentag', tag => {
    const uri = namespace(tag.uri);
    if (++depth > 64 || ++nodes > 262144 || recorded || Object.keys(tag.attributes).length > 128) {
      throw Error('Invalid TTML structure');
    }
    if (depth === 1 && (tag.local !== 'tt' || uri !== ttml)) throw Error('Invalid TTML root');
    if (uri === ttml) {
      if (tag.local === 'region' && ++regions > 128 || tag.local === 'style' && ++styles > 2048) {
        throw Error('Excessive TTML styling');
      }
      if (tag.local === 'p') { paragraph = depth; text = 0; content = true; }
      if (tag.local === 'image' || tag.attributes['smpte:backgroundImage']) content = true;
    }
    const attributes: Parameters<Parser['onopentag']>[0]['attributes'] = Object.create(null);
    for (const attr of Object.values(tag.attributes)) {
      if (attr.value.length > 8192 || attr.name === '__proto__') throw Error('Invalid TTML attribute');
      if (attr.name === 'xml:id' || attr.name === 'style' || attr.name === 'region') {
        const ids = attr.value.trim().split(/\s+/);
        if (ids.length > 128 || ids.some(id => Object.hasOwn(Object.prototype, id))) throw Error('Invalid TTML identifier');
      }
      if (namespace(attr.uri) === smpte && attr.local === 'backgroundImage') content = true;
      attributes[attr.name] = { ...attr, uri: namespace(attr.uri) || null, prefix: attr.prefix || null };
    }
    if (uri === smpte && tag.local === 'image') {
      const id = tag.attributes['xml:id']?.value;
      if (!id || pictures.has('#' + id) || pictures.size >= 4096 ||
        !/^png$/i.test(tag.attributes.imagetype?.value ?? 'PNG') || !/^base64$/i.test(tag.attributes.encoding?.value ?? 'Base64')) {
        throw Error('Unsupported TTML image metadata');
      }
      recorded = { name: '#' + id, data: '' };
    }
    reader.onopentag({ name: tag.name, prefix: tag.prefix || null, local: tag.local, uri: uri || null, value: null, attributes });
  });
  const characters = (value: string) => {
    if (recorded) { recorded.data += value; return; }
    if (paragraph && (text += value.length) > 32768) throw Error('Excessive TTML paragraph');
    reader.ontext(value);
  };
  sax.on('text', characters);
  sax.on('cdata', characters);
  sax.on('closetag', () => {
    if (recorded) { pictures.set(recorded.name, pngResource(recorded.data)); recorded = undefined; }
    if (paragraph === depth) paragraph = 0;
    depth--;
    reader.onclosetag();
  });
  return {
    reader,
    hasContent: () => content,
    image(name: string) {
      const resource = pictures.get(name);
      if (!resource) throw Error('Unresolved TTML image');
      return resource;
    },
  };
}

const errors: ErrorHandler = { warn: () => false, error: () => true, fatal: () => true };

export async function openTtml(input: File, signal: AbortSignal): Promise<DocumentSubtitle> {
  const [imsc, xml] = await Promise.all([import('imsc'), documentText(input, false, signal)]);
  signal.throwIfAborted();
  const { reader, hasContent, image } = ttmlReader();
  const doc = imsc.fromXML(xml, errors, null, reader);
  if (!doc || !hasContent()) throw Error('Empty TTML document');
  const events = doc.getMediaTimeEvents().filter(Number.isFinite);
  if (!events.length) throw Error('Missing TTML timing');
  let previous: ReturnType<typeof imsc.renderHTML> | null = null;
  return {
    times: events.map(time => time * 1000),
    render(index, root, width, height, continuous) {
      // Generate at the original event, avoiding a second floating-point
      // conversion of frame and tick offsets at the edges of an interval.
      const scene = imsc.generateISD(doc, events[index]!, errors);
      previous = imsc.renderHTML(scene, root, image, height, width, false, errors, continuous ? previous : null, continuous);
    },
  };
}
