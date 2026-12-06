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
