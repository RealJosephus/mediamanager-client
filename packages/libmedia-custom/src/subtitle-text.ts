function utf16Encoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
}

/** Decode a local text subtitle using its byte order mark, defaulting to UTF-8. */
export async function readSubtitleText(input: Blob) {
  const bytes = new Uint8Array(await input.arrayBuffer());
  return new TextDecoder(utf16Encoding(bytes)).decode(bytes);
}

/** Browser and engine WebVTT readers expect UTF-8. Preserve the original blob when possible. */
export async function utf8WebVtt(input: File) {
  const prefix = new Uint8Array(await input.slice(0, 2).arrayBuffer());
  const content = utf16Encoding(prefix) ? await readSubtitleText(input) : input;
  return new File([content], input.name.replace(/\.vtt$/i, '.vtt'), { type: 'text/vtt' });
}

export interface TextCue {
  start: number;
  end: number;
  text: string;
  payload?: string;
  settings?: string;
  identifier?: string;
}

function decodeVttEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    switch (named?.toLowerCase()) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'nbsp': return '\u00a0';
      case 'lrm': return '\u200e';
      case 'rlm': return '\u200f';
      default: return match;
    }
  });
}

function vttSeconds(value: string) {
  const parts = /^(?:(\d+):)?([0-5]\d):([0-5]\d)\.(\d{1,3})$/.exec(value.trim());
  if (!parts) return;
  return Number(parts[1] ?? 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]) + Number(parts[4]!.padEnd(3, '0')) / 1000;
}

export function parseWebVttCues(text: string, keepMarkup = false): TextCue[] {
  const cues: TextCue[] = [];
  for (const block of text.replace(/\r\n?/g, '\n').trim().split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.split('\n');
    const timingIndex = lines.findIndex(line => line.includes('-->'));
    if (timingIndex < 0) continue;
    const timing = lines[timingIndex]!.trim();
    const match = /^(\S+)[ \t]*-->[ \t]*(\S+)/.exec(timing);
    if (!match) continue;
    const start = vttSeconds(match[1]!), end = vttSeconds(match[2]!);
    const body = decodeVttEntities(lines.slice(timingIndex + 1).join('\n').replace(/<\/?[^>]+>/g, '')).trim();
    if (start !== undefined && end !== undefined && end > start && body) cues.push({ start, end, text: body,
      ...keepMarkup && { payload: lines.slice(timingIndex + 1).join('\n'), settings: timing.slice(match[0].length).trim(),
        identifier: timingIndex ? lines[timingIndex - 1] : undefined } });
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}
