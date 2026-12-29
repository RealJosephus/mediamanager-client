// @ts-check

/** Only the authenticated account endpoint can supply the redirect scope.
 * The signed, per-window ticket is minted later by the media server.
 * @param {unknown} policy
 * @param {string} root
 * @returns {{windowRedirect: string | null} | undefined}
 */
function windowScope(policy, root) {
  if (!policy || typeof policy !== 'object' || !('Mode' in policy)) return;
  if (policy.Mode === 'BuiltIn' && !('ProxyUrl' in policy)) return { windowRedirect: null };
  if (policy.Mode !== 'External' || !('ProxyUrl' in policy) || typeof policy.ProxyUrl !== 'string'
    || !/^https?:\/\//u.test(policy.ProxyUrl) || /[?#\\\s\u0000-\u001f\u007f]/u.test(policy.ProxyUrl)) return;
  const base = new URL(policy.ProxyUrl);
  if (base.username || base.password || (new URL(root).protocol === 'https:' && base.protocol !== 'https:')) return;
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return { windowRedirect: new URL('stream', base).href };
}

/** A push invalidates the previous answer immediately. A bounded lifetime
 * also covers suspended tabs, failed sockets and servers without push.
 * @param {string} root
 * @param {(path: string, options: RequestInit) => Promise<Response>} request
 */
export function matroskaPolicy(root, request) {
  /** @type {{owner: AbortController, expires: number, scope: Promise<ReturnType<typeof windowScope>>} | undefined} */
  let current;
  let closed = false;
  function invalidate() {
    current?.owner.abort();
    current = undefined;
  }
  async function read() {
    if (closed) return;
    if (!current || current.expires <= Date.now()) {
      invalidate();
      const owner = new AbortController();
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(2500)]);
      const scope = request('Playback/MatroskaProxy', { signal })
        .then(response => response.json()).then(data => windowScope(data, root)).catch(() => undefined);
      current = { owner, scope, expires: Date.now() + 30000 };
    }
    const entry = current;
    const value = await entry.scope;
    // A replacement may already be loading. A late reply cannot reinstate
    // an old proxy or continue a closed session.
    return current === entry ? value : undefined;
  }
  return {
    read,
    async refresh() { invalidate(); await read(); },
    close() { closed = true; invalidate(); },
  };
}
