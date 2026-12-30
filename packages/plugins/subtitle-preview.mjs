// @ts-check
import { credentialUrl } from './media-browser-values.mjs';
import { singleMediaContentType } from '../plugin-sdk/src/index.ts';

const limit = 16 * 1024 * 1024;
const pageLength = 24;
const rowPattern = /[^\n]{1,2048}\n?|\n/gu;

/** @param {Response} response */
async function readBytes(response) {
  const declared = response.headers.get('Content-Length');
  if (response.status !== 200 || !response.body || response.headers.has('Content-Range')
    || !singleMediaContentType(response.headers.get('Content-Type'), { allowXml: true })
    || declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('response');
  }
  const reader = response.body.getReader();
  let bytes = new Uint8Array(16384), size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > limit - size) {
        await reader.cancel();
        throw new Error('response');
      }
      if (size + value.byteLength > bytes.length) {
        const larger = new Uint8Array(Math.min(limit, Math.max(bytes.length * 2, size + value.byteLength)));
        larger.set(bytes);
        bytes = larger;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const encoding = response.headers.get('Content-Encoding');
  const identity = encoding === null ? response.type !== 'cors' : encoding.toLowerCase() === 'identity';
  if (!size || identity && declared !== null && size !== Number(declared)) throw new Error('response');
  return bytes.subarray(0, size);
}

/** Keep provider markup inert. Use the same plain text for every page and
 * never expose the provider identifier or a signed download route to the UI.
 * @param {Response} response */
export async function subtitlePreview(response) {
  const bytes = await readBytes(response);
  const head = new TextDecoder().decode(bytes.subarray(0, 16384));
  const bom = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be'
      : bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 'utf-8' : undefined;
  const charset = /\bcharset\s*=\s*["']?([\w.-]+)/i.exec(response.headers.get('Content-Type') ?? '')?.[1]
    ?? /(?:<meta\b[^>]*?\bcharset|^\s*<\?xml\s+[^>]*?\bencoding)\s*=\s*["']?([\w.-]+)/i.exec(head)?.[1];
  let text;
  try { text = new TextDecoder(bom ?? charset ?? 'utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('response'); }
  if (!text.trim() || /\x00|^\s*(?:<!doctype\s+html|<html\b)/i.test(text) || credentialUrl.test(text)) throw new Error('response');
  // Store page boundaries only. Long ASS events are split on code point
  // boundaries so a single provider line cannot grow the visible schema.
  const offsets = [];
  let lines = 0;
  text = text.replace(/\r\n?/g, '\n');
  for (const match of text.matchAll(rowPattern)) {
    if (lines++ % pageLength === 0) offsets.push(match.index);
  }
  return { text, offsets };
}

/** @param {Awaited<ReturnType<typeof subtitlePreview>>} preview @param {number} page */
export function previewRows(preview, page) {
  const start = preview.offsets[page], end = preview.offsets[page + 1] ?? preview.text.length;
  if (start === undefined) throw new Error('invalid-setting');
  const text = preview.text.slice(start, end);
  const rows = text.match(rowPattern) ?? [];
  return rows.map((line, index) => ({ index: page * pageLength + index, line: line.replace(/\n$/, '') }));
}
