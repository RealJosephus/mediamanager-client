// @ts-check
const operation = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const uncertain = new Set([408, 502, 503, 504]);

/** @param {import('../media-browser-admin.mjs').AdminRequest} request @param {string} serverId */
export function managedRestore(request, serverId) {
  /** @param {string} name @param {HeadersInit} [headers] */
  return async (name, headers) => {
    if (typeof serverId !== 'string' || !serverId.trim()) throw new Error('response');
    // getRandomValues is available over plain HTTP on a local network too.
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    let expected;
    try {
      const response = await request('Backup/Restore', { method: 'POST', headers, timeoutMs: 15 * 60_000,
        body: JSON.stringify({ ArchiveFileName: name, MediaManagerRequestId: requestId }) });
      expected = response.headers.get('X-MediaManager-Restore');
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 204 || expected !== null && !operation.test(expected)) return false;
    } catch (error) {
      // The upstream may have staged the archive when the gateway loses
      // its connection during restart. Only read the commit receipt.
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (!(error instanceof Error) || error.message !== 'request'
          || status !== undefined && !uncertain.has(status)) throw error;
    }
    const end = Date.now() + 90000;
    for (let attempt = 0; Date.now() < end; attempt++) {
      await new Promise(resolve => setTimeout(resolve, attempt < 5 ? 1000 : 3000));
      try {
        const response = await request('Backup/Restore/Status', { timeoutMs: 4000, cache: 'no-store' });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        const status = await response.json();
        if (status?.ServerId !== serverId) return false;
        if (typeof status.LastCommitted !== 'string' || !operation.test(status.LastCommitted)) continue;
        // A prior commit can remain visible during recovery. Never accept
        // another client's restore, even when it used the same ZIP.
        if (expected && status.LastCommitted === expected) return status.LastRequestId === requestId;
        if (status.LastRequestId === requestId) return !expected;
      } catch (error) {
        if (error instanceof Error && ['forbidden', 'unauthorized', 'closed'].includes(error.message)) return false;
        const status = /** @type {{status?: number}} */ (error)?.status;
        if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
      }
    }
    return false;
  };
}
