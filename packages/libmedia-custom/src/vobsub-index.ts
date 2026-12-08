export const maxVobSubBytes = 256 * 1024 * 1024;

function milliseconds(value: string) {
  const match = /^([+-]?)(\d+)(?::([0-5]?\d):([0-5]?\d)([:.])(\d{1,3}))?$/.exec(value.trim());
  if (!match) throw Error('Invalid VobSub time.');
  const frac = match[5] === '.' ? Number(match[6]!.padEnd(3, '0')) : Number(match[6]);
  const total = match[3] === undefined ? Number(match[2]) :
    ((Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1000 + frac;
  return match[1] === '-' ? -total : total;
}

/** Apply IDX cell delays before libbitsub reads cue durations. Its timestamps are unsigned milliseconds. */
export function vobSubTiming(text: string) {
  if (!/^[ \t]*(?:(?:delay|time offset):|timestamp:[ \t]*[+-])/im.test(text)) return { text, origin: 0 };
  let offset = 0, delay = 0, first: number | undefined, previous = -Infinity;
  const normalized = text.replace(/^[ \t]*(time offset|delay|timestamp):[ \t]*([^,\r\n]*)/gim,
    (_line, directive: string, value: string) => {
      const time = milliseconds(value);
      switch (directive.toLowerCase()) {
        case 'time offset': offset = time; return '';
        case 'delay': delay += time; return '';
      }
      // VobSub cell corrections are cumulative and may pull a cue back to the preceding cue.
      if (time + delay < previous) delay = previous - time;
      previous = time + delay;
      first ??= previous;
      const relative = previous - first;
      if (!Number.isSafeInteger(previous) || relative > 0xffffffff) throw Error('VobSub timestamp out of range.');
      const fields = [Math.floor(relative / 3600000), Math.floor(relative / 60000) % 60, Math.floor(relative / 1000) % 60];
      return 'timestamp: ' + fields.map(n => String(n).padStart(2, '0')).join(':') + ':' + String(relative % 1000).padStart(3, '0');
    });
  const origin = (first ?? 0) + offset;
  if (!Number.isSafeInteger(origin)) throw Error('VobSub time offset out of range.');
  return { text: normalized, origin };
}

/** Split a multilingual IDX into views of the original bytes, retaining its global palette and canvas. */
export async function readVobSubTracks(file: File, signal: AbortSignal) {
  const sections: { offset: number; index: number; language: string; title?: Blob; hasCues: boolean }[] = [];
  // IDX directives are ASCII. A single-byte decoder keeps offsets valid in files with non-ASCII comments.
  const decoder = new TextDecoder('latin1');
  let offset = 0, lineStart = 0, prefix = '';
  function finishLine() {
    const header = /^\s*id:\s*([^,\s]+)\s*,\s*index:\s*(\d+)\b/i.exec(prefix);
    const section = sections.at(-1);
    if (header) sections.push({ offset: lineStart, index: Number(header[2]), language: header[1]!, hasCues: false });
    else if (section && !section.hasCues) {
      if (/^\s*timestamp:/i.test(prefix)) section.hasCues = true;
      else {
        const alt = /^[ \t]*alt:[ \t]*/i.exec(prefix);
        if (alt) section.title = file.slice(lineStart + alt[0].length, offset);
      }
    }
    prefix = '';
  }
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const lines = decoder.decode(value).split('\n');
      for (const [i, part] of lines.entries()) {
        // Only the directive at the start of a line is relevant when listing tracks.
        prefix += part.slice(0, 256 - prefix.length);
        offset += part.length;
        if (i < lines.length - 1) { finishLine(); lineStart = ++offset; }
      }
    }
    finishLine();
  } finally { await reader.cancel(); reader.releaseLock(); }
  const tracks = [];
  for (const [i, section] of sections.entries()) {
    if (!section.hasCues) continue;
    const title = section.title && await readTrackTitle(section.title);
    signal.throwIfAborted();
    tracks.push({ index: section.index, language: section.language, title,
      input: sections.length === 1 ? file : new File([
        file.slice(0, sections[0]!.offset), file.slice(section.offset, sections[i + 1]?.offset ?? file.size),
      ], file.name),
    });
  }
  return tracks;
}

async function readTrackTitle(line: Blob) {
  // Match the IDX demuxer's line limit and retain legacy Windows track names.
  const bytes = await line.slice(0, 2048).arrayBuffer();
  let title;
  try { title = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: line.size > bytes.byteLength }); }
  catch { title = new TextDecoder('windows-1252').decode(bytes); }
  return title.trim() || undefined;
}
