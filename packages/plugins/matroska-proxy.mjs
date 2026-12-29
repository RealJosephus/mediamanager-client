// @ts-check

/** @param {unknown} value */
function secureBase(value) {
  if (typeof value !== 'string' || /[?#\\\s]/u.test(value)) throw Error('address');
  let url;
  try { url = new URL(value); } catch { throw Error('address'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    || url.username || url.password) throw Error('address');
  return url.href.replace(/\/*$/, '/');
}

// Keep the full approval path within the same budget, including storage reads
// and transports that stop observing abort after returning response headers.
/** @template T @param {AbortSignal} lifetime @param {(signal: AbortSignal) => Promise<T>} work */
async function authorization(lifetime, work) {
  const timer = new AbortController();
  const signal = AbortSignal.any([lifetime, timer.signal]);
  const timeout = setTimeout(() => timer.abort(), 8000);
  /** @type {() => void} */
  let cancel = () => {};
  try {
    if (signal.aborted) return;
    /** @type {Promise<undefined>} */
    const aborted = new Promise(resolve => {
      cancel = () => resolve(undefined);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([aborted, work(signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

/** @param {Response} response @param {AbortSignal} signal */
async function ticketBody(response, signal) {
  const limit = 64 * 1024;
  if (signal.aborted || !response.ok || Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  if (!response.body?.getReader) {
    const data = await response.arrayBuffer();
    if (signal.aborted || data.byteLength > limit) return;
    return JSON.parse(new TextDecoder().decode(data));
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > limit) { cancel(); return; }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/**
 * The issuer is mounted under this slot's media API root. The separately configured
 * stream endpoint receives only the short-lived ticket returned by that issuer.
 * @param {{source: string, userId: string, deviceId: string, storage: import('../plugin-sdk/src/index.ts').ScopedStorage,
 * token: () => string, transport: typeof fetch}} slot
 */
export function profileMatroskaProxy({ source, userId, deviceId, storage, token, transport }) {
  /** @typedef {{itemId: string, mediaSourceId: string, playSessionId: string, audioStreamIndex: number, audioStreamIndices: readonly number[],
   * directPlayProfile: {Container: string, VideoCodec: string, AudioCodec: string}}} Selection */
  /** @typedef {import('../plugin-sdk/src/index.ts').SourceMatroskaWindows} Descriptor */
  /** @typedef {{selection: Selection, stream: string, lifetime: AbortController, initialEndpoint?: string, lease?: Descriptor, pending?: Promise<Descriptor | undefined>}} Active */
  /** @type {Active | undefined} */
  let active;
  /** @type {AbortController | undefined} */
  let lifetime;
  let updating = false;
  let write = Promise.resolve();
  function stop() {
    const previous = lifetime;
    lifetime = undefined;
    active = undefined;
    previous?.abort();
  }

  async function consent() {
    if (updating) return;
    const version = write;
    const raw = await storage.get('externalProxy');
    if (updating || write !== version) return;
    try {
      const saved = JSON.parse(raw ?? 'false');
      if (saved?.source === source && saved.userId === userId && saved.base) return new URL('stream', secureBase(saved.base)).href;
    } catch { /* Missing or invalid slot settings leave delegation off. */ }
  }

  /** @param {Active} current @param {AbortSignal} signal */
  async function issue(current, signal) {
    const credential = token();
    if (signal.aborted || current !== active || !credential) return;
    const response = await transport(new URL('mediamanager-proxy/tickets', secureBase(source)), {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Emby-Token': credential },
      signal,
      body: JSON.stringify({ ...current.selection, userId, deviceId }),
    });
    const payload = await ticketBody(response, signal);
    if (!payload || signal.aborted || current !== active) return;
    const { endpoint, expiresAtMs, audioStreamIndices } = payload;
    const expected = current.selection.audioStreamIndices;
    if (!Array.isArray(audioStreamIndices) || audioStreamIndices.length !== expected.length
      || expected.some((index, i) => index !== audioStreamIndices[i])) return;
    if (typeof endpoint !== 'string' || /[#\\\s]/u.test(endpoint)) return;
    const url = new URL(endpoint);
    const ticket = url.searchParams.get('ticket');
    if (!ticket || !/^[\w-]+\.[\w-]+$/u.test(ticket) || url.search !== '?ticket=' + ticket) return;
    url.search = '';
    if (url.href !== current.stream
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 6 * 60_000
      || await consent() !== current.stream || active !== current || signal.aborted
      || token() !== credential || expiresAtMs <= Date.now()) return;
    url.searchParams.set('ticket', ticket);
    return current.lease = { endpoint: url.href, expiresAtMs, windowParameter: 'window', tracksParameter: 'keepTracks', layoutParameter: 'layout' };
  }

  /** Check slot consent and the original selection, even if a server reuses a session ID.
   * @param {string} sessionId @param {string} initialEndpoint */
  async function renew(sessionId, initialEndpoint) {
    const current = active;
    if (!current || !initialEndpoint || current.initialEndpoint !== initialEndpoint || current.selection.playSessionId !== sessionId || !token()) return;
    if (!current.pending) current.pending = authorization(current.lifetime.signal, async signal => {
      const approved = await consent();
      if (active !== current || signal.aborted || !token()) return;
      if (approved !== current.stream) { stop(); return; }
      if (current.lease?.expiresAtMs && current.lease.expiresAtMs > Date.now() + 5000) return current.lease;
      return issue(current, signal);
    }).catch(() => undefined).finally(() => { current.pending = undefined; });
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
    // Close the slot immediately. Concurrent settings writes must commit in
    // invocation order. A failed write must never reactivate prior approval.
    updating = true;
    stop();
    const change = write.catch(() => {}).then(() =>
      storage.set('externalProxy', JSON.stringify(base ? { source, userId, base } : false)));
    write = change;
    await change;
    if (write === change) updating = false;
    return base;
  }

  return {
    stop, renew, proxyBase,
    /** @param {Selection} selection
     * @returns {Promise<Pick<import('../plugin-sdk/src/index.ts').SourcePreparedStream, 'matroskaWindows' | 'streamStripStats'> | undefined>} */
    async prepare(selection) {
      stop();
      const indices = selection.audioStreamIndices;
      if (!Array.isArray(indices) || indices.length < 2 || !indices.includes(selection.audioStreamIndex) ||
        indices.some((value, i) => !Number.isSafeInteger(value) || value < 0 || (i > 0 && value <= indices[i - 1]))) return;
      // Renewal must use the exact stream order that opened this decoder.
      selection = { ...selection, audioStreamIndices: [...indices], directPlayProfile: { ...selection.directPlayProfile } };
      const selectionLifetime = new AbortController();
      lifetime = selectionLifetime;
      try {
        const matroskaWindows = await authorization(selectionLifetime.signal, async signal => {
          const stream = await consent();
          if (!stream || signal.aborted || lifetime !== selectionLifetime) return;
          const current = { selection, stream, lifetime: selectionLifetime };
          active = current;
          return issue(current, signal);
        });
        const current = active;
        if (matroskaWindows && current?.lifetime === selectionLifetime && !selectionLifetime.signal.aborted) {
          current.initialEndpoint = matroskaWindows.endpoint;
          return { matroskaWindows };
        }
        if (!current && lifetime === selectionLifetime) { stop(); return; }
      } catch { /* Continue with the source-authorized direct stream. */ }
      if (lifetime !== selectionLifetime) return;
      stop();
      return { streamStripStats: { deliveryMode: /** @type {const} */ ('server'), fallbackReason: 'External proxy authorization unavailable' } };
    },
  };
}
