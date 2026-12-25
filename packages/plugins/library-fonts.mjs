// @ts-check

/** Only publish individual font resources for the current video. The server
 * directory and the rest of the encoding configuration stay in the plugin.
 * @param {(path: string, init?: import('../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<Response>} request
 * @param {string} root
 * @param {(id: string) => string | undefined} active */
export function libraryFonts(request, root, active) {
  /** @param {string} id */
  return async id => {
    const token = active(id);
    if (!token) return [];
    const timeoutMs = 5000;
    const encoding = await (await request('System/Configuration/encoding', { timeoutMs })).json();
    if (active(id) !== token || encoding?.EnableFallbackFont !== true) return [];
    const entries = await (await request('FallbackFont/Fonts', { timeoutMs })).json();
    if (active(id) !== token || !Array.isArray(entries)) return [];
    const files = [], seen = new Set();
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
