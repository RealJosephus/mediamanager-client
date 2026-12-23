// @ts-check

import { imageAttachment, validImageAttachment } from '../plugin-sdk/src/image-data.ts';

/** Only explicit media uploads can override normal JSON requests.
 * @param {HeadersInit | undefined} headers */
export function bodyType(headers) {
  const hint = headers && new Headers(headers).get('Content-Type');
  return hint === 'image/png' || hint === 'image/jpeg' || hint === 'text/plain' ? hint : 'application/json';
}

/** @param {unknown} attachment */
export function uploadImage(attachment) {
  if (!validImageAttachment(attachment)) throw new Error('invalid-setting');
  const end = attachment.indexOf(';');
  return { method: 'POST', headers: { 'Content-Type': attachment.slice(5, end) },
    body: attachment.slice(attachment.indexOf(',') + 1), timeoutMs: 120000 };
}

// Some source runtimes have neither btoa nor a Node Buffer. Avoid converting
// the whole byte array to a string of character arguments.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** @param {Uint8Array} bytes */
function encode(bytes) {
  const parts = [];
  let block = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    block += alphabet.charAt(n >> 18) + alphabet.charAt((n >> 12) & 63)
      + (i + 1 < bytes.length ? alphabet.charAt((n >> 6) & 63) : '=')
      + (i + 2 < bytes.length ? alphabet.charAt(n & 63) : '=');
    if (block.length === 8192) { parts.push(block); block = ''; }
  }
  return parts.join('') + block;
}

/** @param {Response} response */
async function bytes(response) {
  const limit = 4 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('response');
  }
  if (!response.body?.getReader) {
    const data = await response.arrayBuffer();
    if (data.byteLength > limit) throw new Error('response');
    return new Uint8Array(data);
  }
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > limit) { await reader.cancel(); throw new Error('response'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(length);
  let p = 0;
  for (const chunk of chunks) { data.set(chunk, p); p += chunk.length; }
  return data;
}

/** Keep the authenticated fetch inside the source. Never put the server key
 * or a private filesystem path into the host's schema.
 * @param {import('./media-browser-admin.mjs').AdminRequest} request @param {string} resource @param {string} [tag] */
export async function readArtwork(request, resource, tag) {
  const result = await request(resource + '?Format=Png&MaxWidth=640&MaxHeight=640&EnableImageEnhancers=false'
    + (tag ? '&Tag=' + encodeURIComponent(tag) : ''));
  const image = imageAttachment(encode(await bytes(result)));
  if (!image) throw new Error('response');
  return image.source;
}
