function timestamp(value: string) {
  const parts = /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{1,3})$/.exec(value);
  if (!parts) return;
  const hours = Number(parts[1]), minutes = parts[2]!, seconds = parts[3]!, fraction = parts[4]!.padEnd(3, '0');
  const milliseconds = ((hours * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + Number(fraction);
  if (Number.isSafeInteger(milliseconds)) return {
    milliseconds, text: String(hours).padStart(2, '0') + ':' + minutes + ':' + seconds + '.' + fraction,
  };
}

/** Give browser text tracks and the software player the same cues and UTF-8 encoding. */
export async function subRipToWebVtt(input: File): Promise<File> {
  const bytes = new Uint8Array(await input.arrayBuffer());
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const text = new TextDecoder(encoding).decode(bytes).replace(/\r\n?/g, '\n');
  const cues = ['WEBVTT\n\n'];
  for (const block of text.trim().split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.split('\n');
    const numbered = /^\d+$/.test(lines[0]!.trim());
    const timing = lines[numbered ? 1 : 0]?.trim().match(/^(\S+?)[ \t]*-->[ \t]*(\S+)(?:[ \t]+.*)?$/);
    if (!timing) continue;
    const start = timestamp(timing[1]!), end = timestamp(timing[2]!);
    const payload = lines.slice(numbered ? 2 : 1).join('\n');
    if (!start || !end || end.milliseconds <= start.milliseconds || !payload.trim()) continue;
    if (numbered) cues.push(lines[0]!.trim() + '\n');
    cues.push(start.text + ' --> ' + end.text + '\n' + payload.replaceAll('-->', '--&gt;') + '\n\n');
  }
  if (cues.length === 1) throw new Error('The SubRip file contains no readable cues');
  return new File(cues, input.name.replace(/\.srt$/i, '.vtt'), { type: 'text/vtt' });
}
