// @ts-check
import { authenticatePlayback } from './media-browser-auth.mjs';
import { key } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceSubtitleFont} SubtitleFont */

/** A remux or transcode can drop the edition's original font attachments.
 * Bind every URL to the negotiated video, edition and attachment index before
 * authorizing it. Attachment indexes are independent of subtitle track IDs.
 * @param {unknown} entries
 * @param {string} itemId
 * @param {string} sourceId
 * @param {string} root
 * @param {string} token
 * @param {(target: string, root: string) => URL} resolve
 * @param {boolean} [linked] */
export function editionFonts(entries, itemId, sourceId, root, token, resolve, linked = false) {
  /** @type {SubtitleFont[]} */
  const files = [];
  if (!Array.isArray(entries)) return files;
  const prefix = new URL(root).pathname;
  const seen = new Set();
  for (const entry of entries) {
    if (linked && (entry?.Type !== 'Attachment' || entry.IsExternalUrl || entry.IsExternal)) continue;
    const index = entry?.Index;
    if (!Number.isSafeInteger(index) || index < 0 || seen.has(index) || typeof entry.DeliveryUrl !== 'string') continue;
    const mime = typeof entry.MimeType === 'string' ? entry.MimeType.replace(/;.*/, '').trim().toLowerCase() : '';
    const name = entry.FileName ?? entry.Filename ?? (linked ? entry.DisplayTitle : undefined);
    const fileName = typeof name === 'string' && name.length <= 512 && !/[/\\\u0000-\u001f\u007f]/u.test(name) ? name : undefined;
    const font = /^font\/(?:otf|ttf|collection|woff2?)$/.test(mime)
      || /^application\/(?:vnd\.ms-opentype|(?:x-)?(?:truetype|opentype)-font|(?:x-)?font-(?:ttf|otf|ttc|truetype|opentype|sfnt|woff2?))$/.test(mime);
    if (!font && !((!mime || mime === 'application/octet-stream') && (/\.(?:ot[fc]|tt[fc]|woff2?)$/i.test(fileName ?? '')
      || /^(?:ttf|otf)$/i.test(entry.Codec)))) continue;
    try {
      const target = resolve(entry.DeliveryUrl, root);
      if (target.origin !== new URL(root).origin || !target.pathname.startsWith(prefix)) continue;
      const route = /^Videos\/([^/]+)\/([^/]+)\/Attachments\/(\d+)(\/Stream)?$/i.exec(target.pathname.slice(prefix.length));
      if (!route?.[1] || !route[2] || (!linked && route[4]) || route[3] !== String(index) || key(decodeURIComponent(route[1])) !== key(itemId)
        || key(decodeURIComponent(route[2])) !== key(sourceId)) continue;
      if ([...target.searchParams].some(([name, value]) => {
        if (/^(?:itemId|videoId)$/i.test(name)) return key(value) !== key(itemId);
        if (/^mediaSourceId$/i.test(name)) return key(value) !== key(sourceId);
        return /^(?:index|attachmentIndex)$/i.test(name) && value !== String(index);
      })) continue;
      const url = authenticatePlayback(target, root, linked ? 'api_key' : 'ApiKey', token).href;
      files.push({ url, attachment: true, ...(fileName && { fileName }) });
      seen.add(index);
    } catch { /* A missing or malformed optional font must not reject playback. */ }
  }
  return files;
}

/** Only publish individual font resources for the current video. The server
 * directory and the rest of the encoding configuration stay in the plugin.
 * @param {(path: string, init?: import('../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<Response>} request
 * @param {string} root
 * @param {(id: string) => { fontAttachments?: readonly SubtitleFont[] } | undefined} active
 * @param {() => string} accessToken */
export function libraryFonts(request, root, active, accessToken) {
  /** @param {string} id */
  return async id => {
    const session = active(id), token = accessToken();
    if (!token || !session) return [];
    const current = () => active(id) === session && accessToken() === token;
    const files = [...(session.fontAttachments ?? [])];
    // Reserve time to actually download the edition fonts even if the
    // optional server-wide configuration or directory takes too long.
    const options = { timeoutMs: 5000, signal: AbortSignal.timeout(5000) };
    let entries;
    try {
      const encoding = await (await request('System/Configuration/encoding', options)).json();
      if (!current()) return [];
      if (encoding?.EnableFallbackFont !== true) return files;
      entries = await (await request('FallbackFont/Fonts', options)).json();
    } catch (error) {
      // Some viewers can read the video but cannot inspect encoding settings.
      if (error instanceof Error && error.message === 'unauthorized') return [];
      return current() ? files : [];
    }
    if (!current()) return [];
    if (!Array.isArray(entries)) return files;
    const seen = new Set();
    let remaining = 20 * 1024 * 1024;
    for (const entry of entries) {
      const name = entry?.Name, size = entry?.Size;
      if (typeof name !== 'string' || /[\/\\\u0000-\u001f\u007f]/u.test(name)
        || !/\.(?:otf|ttf|woff2?)$/i.test(name) || seen.has(name)
        || !Number.isSafeInteger(size) || size <= 0 || size >= remaining) continue;
      let url;
      try { url = new URL('FallbackFont/Fonts/' + encodeURIComponent(name), root); }
      catch { continue; }
      url.searchParams.set('ApiKey', token);
      files.push({ url: url.href, size });
      remaining -= size;
      seen.add(name);
    }
    return files;
  };
}
