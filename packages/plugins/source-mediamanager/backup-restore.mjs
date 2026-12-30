// @ts-check
const operation = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** @param {import('../media-browser-admin.mjs').AdminRequest} request @param {string} serverId */
export function managedRestore(request, serverId) {
  /** @param {string} name @param {HeadersInit} [headers] */
  return async (name, headers) => {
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
      // The service stages the archive before replying and can restart even
      // when the response is lost. No retry may submit a second restore.
      if (!(error instanceof Error) || error.message !== 'request' || 'status' in error) throw error;
    }
    if (!serverId) return false;
    const end = Date.now() + 90000;
    for (let attempt = 0; Date.now() < end; attempt++) {
      await new Promise(resolve => setTimeout(resolve, attempt < 5 ? 1000 : 3000));
      try {
        const status = await (await request('Backup/Restore/Status', { timeoutMs: 4000 })).json();
        if (status?.ServerId !== serverId) return false;
        if (typeof status.LastCommitted !== 'string' || !operation.test(status.LastCommitted)) continue;
        // A server predating request correlation must still confirm the
        // exact operation from the response. A lost response needs both
        // the committed operation and the client's own request identifier.
        if (expected && status.LastCommitted === expected)
          return status.LastRequestId === undefined || status.LastRequestId === requestId;
        if (status.LastRequestId === requestId) return !expected;
      } catch (error) {
        if (error instanceof Error && ['forbidden', 'unauthorized', 'closed'].includes(error.message)) return false;
      }
    }
    return false;
  };
}
