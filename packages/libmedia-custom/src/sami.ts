import { Parser } from 'htmlparser2';
import { documentText, type DocumentSubtitle } from './document-text.ts';
import { applySamiStyle, samiRules, samiStyle, type SamiStyle } from './sami-style.ts';

interface Part {
  tag: string;
  style: SamiStyle;
  children: (Part | string)[];
}
interface Paragraph extends Part {
  channel: string;
  source: boolean;
  visible: boolean;
}
interface Block {
  start: number;
  end: number;
  lines: Paragraph[];
}
export interface SamiChannel { channel: string; language?: string; title: string }

const inline = new Set(['b', 'i', 'strong', 'em', 'small', 'big', 'u', 'font', 'br', 'bdo', 's', 'strike', 'sub', 'sup',
  'span', 'tt', 'q', 'cite', 'code', 'ruby', 'rp', 'rt', 'mark', 'abbr', 'bdi', 'del', 'ins', 'samp', 'var']);
const forbidden = new Set(['script', 'noscript', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'textarea', 'title', 'audio', 'video']);
const milliseconds = (value?: string) => value && /^\s*\d+(?:\.\d+)?\s*$/.test(value) &&
  Number(value) <= Number.MAX_SAFE_INTEGER ? Number(value) : undefined;

export function parseSami(text: string) {
  let styles = '', sheet = samiRules(''), metrics = '', collecting: 'styles' | 'metrics' | undefined;
  let block: Block | undefined, line: Paragraph | undefined, skipped: string | undefined;
  let count = 0, chars = 0, root = false;
  const stack: Part[] = [], blocks: Block[] = [];
  const channels = new Map<string, SamiChannel>();
  const finish = () => { line = undefined; stack.length = 0; };
  function paragraph(attrs: Record<string, string>) {
    if (!block) return;
    finish();
    const channel = (attrs.class ?? '').trim().toLowerCase();
    if (channel.length > 128) throw Error('Invalid SAMI class');
    const style = samiStyle(sheet, 'p', attrs);
    if (channel && !channels.has(channel)) {
      if (channels.size >= 64) throw Error('Too many SAMI channels');
      channels.set(channel, { channel, language: style.lang, title: style.name || attrs.class!.trim() });
    }
    line = { tag: 'p', channel, source: attrs.id?.toLowerCase() === 'source', style, visible: false, children: [] };
    stack.push(line);
    block.lines.push(line);
  }
  const parser = new Parser({
    onopentag(name, attrs) {
      if (++count > 262144) throw Error('Too many SAMI elements');
      if (skipped) return;
      if (forbidden.has(name)) { skipped = name; return; }
      if (name === 'sami') root = true;
      else if (name === 'style') collecting = 'styles';
      else if (name === 'samiparam') collecting = 'metrics';
      else if (name === 'sync') {
        finish();
        if (!blocks.length) sheet = samiRules(styles);
        const start = milliseconds(attrs.start);
        if (start === undefined || start < (block?.start ?? 0)) throw Error('Invalid SAMI synchronization');
        const end = milliseconds(attrs.end) ?? Infinity;
        if (end <= start) throw Error('Invalid SAMI interval');
        if (block?.start === start) block.end = Math.min(end, block.end);
        else {
          block = { start, end, lines: [] };
          blocks.push(block);
          chars = 0;
        }
      } else if (block && !collecting) {
        if (name === 'p') paragraph(attrs);
        else if (inline.has(name)) {
          if (!line) paragraph({});
          if (stack.length > 48) throw Error('SAMI nesting limit exceeded');
          const node: Part = { tag: name, style: samiStyle(sheet, name, attrs), children: [] };
          stack.at(-1)!.children.push(node);
          if (name !== 'br') stack.push(node);
        }
      }
    },
    onclosetag(name) {
      if (skipped) {
        if (skipped === name) skipped = undefined;
        return;
      }
      if (name === 'style' || name === 'samiparam') collecting = undefined;
      else if (name === 'p' || name === 'sync' || name === 'body') finish();
      else if (inline.has(name)) {
        const index = stack.findLastIndex(node => node.tag === name);
        if (index >= 1) stack.length = index;
      }
    },
    ontext(value) {
      if (skipped) return;
      if (collecting === 'styles') styles += value;
      else if (collecting === 'metrics') metrics += value;
      else if (block) {
        if (!line && !value.trim()) return;
        if (!line) paragraph({});
        chars += value.length;
        if (chars > 65536) throw Error('Excessive SAMI caption text');
        if (value.trim()) line!.visible = true;
        const contents = stack.at(-1)!.children;
        const last = contents.at(-1);
        if (typeof last === 'string') contents[contents.length - 1] = last + value;
        else contents.push(value);
      }
    },
    oncomment(value) {
      if (collecting === 'metrics') metrics += value;
      else if (collecting === 'styles') styles += value;
    },
  }, { decodeEntities: true, recognizeSelfClosing: true });
  parser.end(text);
  if (!root || !blocks.length || !blocks.some(b => b.lines.some(l => l.visible))) throw Error('Invalid SAMI document');
  const duration = milliseconds(/\bduration\s*:\s*([\d.]+)/i.exec(metrics)?.[1]) ?? Infinity;
  const priority = [...sheet.keys()].filter(k => /^(?:p)?\./.test(k)).map(k => k.slice(k.indexOf('.') + 1));
  const order = (v: string) => priority.includes(v) ? priority.indexOf(v) : priority.length;
  const tracks = [...channels.values()].sort((a, b) => order(a.channel) - order(b.channel));
  if (!tracks.length) tracks.push({ channel: '', title: '' });
  return { tracks, blocks, duration };
}

type Sami = ReturnType<typeof parseSami>;

/** Seekable states include the last speaker change. A blank caption
 * suppresses the speaker too, without discarding it for the next line. */
export function samiStates(doc: Sami, channel: string) {
  if (!doc.tracks.some(t => t.channel === channel)) throw Error('Unknown SAMI channel');
  const times: number[] = [], states: Paragraph[][] = [];
  let speaker: Paragraph | undefined;
  for (const [i, block] of doc.blocks.entries()) {
    const next = doc.blocks[i + 1]?.start ?? Infinity;
    const end = Math.min(next, block.end, doc.duration > block.start ? doc.duration : Infinity);
    const lines: Paragraph[] = [];
    for (const line of block.lines) {
      if (line.channel && line.channel !== channel) continue;
      if (line.source) speaker = line.visible ? line : undefined;
      else if (line.visible) lines.push(line);
    }
    if (speaker && lines.length) lines.unshift(speaker);
    times.push(block.start);
    states.push(lines);
    if (end < next) { times.push(end); states.push([]); }
  }
  return { times, states };
}

function append(parent: HTMLElement, element: Part | string) {
  if (typeof element === 'string') { parent.append(element); return; }
  const tag = element.tag;
  const node = parent.ownerDocument.createElement(tag === 'font' || tag === 'p' ? 'span' : tag);
  applySamiStyle(node, element.style);
  for (const child of element.children) append(node, child);
  parent.append(node);
}

export async function inspectSami(input: File, signal: AbortSignal) {
  return parseSami(await documentText(input, true, signal)).tracks;
}

export async function openSami(input: File, signal: AbortSignal, channel?: string, language?: string): Promise<DocumentSubtitle> {
  const doc = parseSami(await documentText(input, true, signal));
  const tag = language?.toLowerCase().replaceAll('_', '-');
  const chosen = channel ?? (tag && (doc.tracks.find(t => t.language?.toLowerCase() === tag)
    ?? doc.tracks.find(t => t.language?.toLowerCase().split('-')[0] === tag.split('-')[0]))?.channel) ?? doc.tracks[0]!.channel;
  const { times, states } = samiStates(doc, chosen || doc.tracks[0]!.channel);
  return {
    times,
    render(index, root, _width, height) {
      const area = root.ownerDocument.createElement('div');
      area.className = 'sami-lines';
      area.style.fontSize = height / 15 + 'px';
      for (const paragraph of states[index]!) {
        const row = root.ownerDocument.createElement('div');
        const { 'text-align': align, direction, 'writing-mode': writing, ...text } = paragraph.style.rules;
        if (align) row.style.textAlign = align;
        if (direction) row.style.direction = direction;
        if (writing) row.style.writingMode = writing;
        for (const [key, value] of Object.entries(text)) if (key.startsWith('margin-')) {
          row.style.setProperty(key, value);
          delete text[key];
        }
        append(row, { ...paragraph, style: { ...paragraph.style, rules: text } });
        area.append(row);
      }
      root.append(area);
    },
  };
}
