// @ts-check
/** @typedef {Record<string, unknown>} WireObject */
/** @param {unknown} value @returns {value is WireObject} */
export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Keep every shared identity available for conflict checks. Entity-specific
// MusicBrainz fields are resolved by the card mapper once the kind is known.
/** @param {unknown} raw */
export function extractProviderIds(raw) {
  /** @type {import('../plugin-sdk/src/index.ts').ProviderIds} */
  const ids = {};
  if (!record(raw)) return ids;
  for (const [field, value] of Object.entries(raw)) {
    const key = field.toLowerCase();
    if (key !== 'tmdb' && key !== 'imdb' && key !== 'tvdb' && key !== 'anilist' && key !== 'musicbrainz') continue;
    if (typeof value !== 'string' || !value.trim()) continue;
    const id = key === 'imdb' || key === 'musicbrainz' ? value.trim().toLowerCase() : value.trim();
    // Two differently cased keys must not make identity depend on wire order.
    if (ids[key] && ids[key] !== id) return {};
    ids[key] = id;
  }
  return ids;
}

/** @param {unknown} value @returns {WireObject[]} */
export function rows(value, limit = 2048) {
  if (!Array.isArray(value) || value.length > limit || !value.every(record)) throw new Error('response');
  return value;
}

export const credentialUrl = /(?:[?&](?:api[_-]?key|access[_-]?token|x-emby-token|token|password)=|:\/\/[^/\s]+@|\bBearer\s+[\w.-]+)/i;
/** @param {unknown} value */
export function display(value, fallback = '') {
  if (typeof value !== 'string' || value.length > 8192 || credentialUrl.test(value)) return fallback;
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim() || fallback;
}

const limit = 4 * 1024 * 1024;
/** @param {Response} response @returns {Promise<unknown>} */
export async function json(response) {
  if (Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('response');
  }
  const reader = response.body?.getReader();
  let text;
  if (reader) {
    const decoder = new TextDecoder(), parts = /** @type {string[]} */ ([]);
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw new Error('response'); }
        parts.push(decoder.decode(value, { stream: true }));
      }
      text = parts.join('') + decoder.decode();
    } finally { reader.releaseLock(); }
  } else text = await response.text();
  if (text.length > limit) throw new Error('response');
  try { return JSON.parse(text); } catch { throw new Error('response'); }
}
