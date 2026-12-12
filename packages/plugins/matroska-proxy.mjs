// @ts-check

/** @param {unknown} value */
function secureBase(value) {
  if (typeof value !== 'string') throw Error('address');
  let url;
  try { url = new URL(value); } catch { throw Error('address'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    || url.username || url.password || url.search || url.hash) throw Error('address');
  return url.href.replace(/\/*$/, '/');
}

/**
 * The issuer is mounted under this slot's media API root. The separately configured
 * stream endpoint receives only the short-lived ticket returned by that issuer.
 * @param {{source: string, userId: string, deviceId: string, storage: import('../plugin-sdk/src/index.ts').ScopedStorage,
 * token: () => string, transport: typeof fetch}} slot
 */
export function profileMatroskaProxy({ source, userId, deviceId, storage, token, transport }) {
  /** @typedef {{itemId: string, mediaSourceId: string, playSessionId: string, audioStreamIndex: number,
   * directPlayProfile: {Container: string, VideoCodec: string, AudioCodec: string}}} Selection */
  /** @typedef {import('../plugin-sdk/src/index.ts').SourceMatroskaWindows} Descriptor */
  /** @typedef {{selection: Selection, stream: string, lifetime: AbortController, initialEndpoint?: string, lease?: Descriptor, pending?: Promise<Descriptor | undefined>}} Active */
  /** @type {Active | undefined} */
  let active;
  let generation = 0;
  function stop() { generation++; active?.lifetime.abort(); active = undefined; }

  async function consent() {
    const raw = await storage.get('externalProxy');
    try {
      const saved = JSON.parse(raw ?? 'false');
      if (saved?.source === source && saved.userId === userId && saved.base) return new URL('stream', secureBase(saved.base)).href;
    } catch { /* Missing or invalid slot settings leave delegation off. */ }
  }

  /** @param {Active} current */
  async function issue(current) {
    const response = await transport(new URL('mediamanager-proxy/tickets', secureBase(source)), {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Emby-Token': token() },
      signal: AbortSignal.any([current.lifetime.signal, AbortSignal.timeout(8000)]),
      body: JSON.stringify({ ...current.selection, userId, deviceId }),
    });
    if (!response.ok) { await response.body?.cancel(); return; }
    const { endpoint, expiresAtMs } = await response.json();
    const url = new URL(endpoint);
    const ticket = url.searchParams.get('ticket');
    url.search = '';
    if (url.href !== current.stream || typeof ticket !== 'string' || !/^[\w-]+\.[\w-]+$/u.test(ticket)
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 6 * 60_000
      || await consent() !== current.stream || active !== current) return;
    url.searchParams.set('ticket', ticket);
    return current.lease = { endpoint: url.href, expiresAtMs, windowParameter: 'window', tracksParameter: 'keepTracks', layoutParameter: 'layout' };
  }

  /** Check slot consent and the original selection, even if a server reuses a session ID.
   * @param {string} sessionId @param {string} initialEndpoint */
  async function renew(sessionId, initialEndpoint) {
    const current = active;
    if (!current || !initialEndpoint || current.initialEndpoint !== initialEndpoint || current.selection.playSessionId !== sessionId || !token()) return;
    const approved = await consent();
    if (active !== current) return;
    if (approved !== current.stream) { stop(); return; }
    if (current.lease?.expiresAtMs && current.lease.expiresAtMs > Date.now() + 5000) return current.lease;
    if (!current.pending) current.pending = issue(current).finally(() => { current.pending = undefined; });
    return current.pending;
  }

  /** Read, replace or withdraw this slot's approval. @param {string | null} [value] */
  async function proxyBase(value) {
    if (value === undefined) {
      const stream = await consent();
      return stream ? new URL('.', stream).href : null;
    }
    const base = value === null ? null : secureBase(value);
    if (base) secureBase(source);
    stop();
    await storage.set('externalProxy', JSON.stringify(base ? { source, userId, base } : false));
    return base;
  }

  return {
    stop, renew, proxyBase,
    /** @param {Selection} selection */
    async prepare(selection) {
      stop();
      const currentGeneration = generation;
      try {
        const stream = await consent();
        if (!stream || currentGeneration !== generation) return;
        /** @type {Active} */
        const current = { selection, stream, lifetime: new AbortController() };
        active = current;
        const matroskaWindows = await issue(current);
        if (matroskaWindows && current === active) {
          current.initialEndpoint = matroskaWindows.endpoint;
          return { matroskaWindows };
        }
      } catch { /* Continue with the source-authorized direct stream. */ }
      if (currentGeneration !== generation) return;
      stop();
      return { streamStripStats: { deliveryMode: /** @type {const} */ ('server'), fallbackReason: 'External proxy authorization unavailable' } };
    },
  };
}
