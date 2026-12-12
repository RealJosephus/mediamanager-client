// On insecure LAN origins the Web Locks API is absent. Only the connection
// that created a database version owns it. Every subsequent upgrade waits for
// that connection to close, even across a window / SharedWorker boundary.
// There is no live transaction, heartbeat or expiry while a movie is playing.
function acquire(name: string, signal?: AbortSignal): Promise<IDBDatabase | undefined> {
  const wait = !!signal;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = () => finish();
    // A non-waiting group claim can also be queued behind a blocked upgrade,
    // in which case the browser won't dispatch 'blocked' to this request yet.
    const timeout = wait ? undefined : setTimeout(cancel, 1500);
    function finish(database?: IDBDatabase, error?: unknown) {
      if (settled) { database?.close(); return; }
      settled = true;
      signal?.removeEventListener('abort', cancel);
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(database);
    }
    function open(version?: number) {
      if (settled || signal?.aborted) { finish(); return; }
      let request: IDBOpenDBRequest;
      try { request = indexedDB.open(name, version); }
      catch (reason) { finish(undefined, reason); return; }
      let upgraded = false;
      request.onblocked = () => { if (!wait) finish(); };
      request.onupgradeneeded = () => {
        if (settled) request.transaction?.abort();
        else upgraded = true;
      };
      request.onerror = event => {
        event.preventDefault();
        if (request.error?.name === 'VersionError' && !settled) open();
        else finish(undefined, request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (upgraded) { finish(db); return; }
        // Another requester may have acquired this exact version first.
        db.close();
        open(db.version + 1);
      };
    }
    signal?.addEventListener('abort', cancel, { once: true });
    open();
  });
}

export function socketLocks(lost: (slotId: string) => void) {
  if (typeof navigator.locks?.request === 'function') return navigator.locks;
  if (typeof indexedDB === 'undefined') return;
  return {
    async request(name: string, { signal }: { signal: AbortSignal }, run: () => Promise<void>) {
      const owner = await acquire(name, signal);
      if (!owner) return;
      owner.onclose = () => { if (!signal.aborted) lost(name.slice(name.indexOf(':') + 1)); };
      try { if (!signal.aborted) await run(); }
      finally { owner.close(); }
    },
  };
}

export async function claimGroup(slotId: string, lost: () => void): Promise<() => void> {
  const name = 'mediamanager.library.group:' + slotId;
  if (typeof navigator.locks?.request === 'function') {
    return new Promise((resolve, reject) => {
      void navigator.locks.request(name, { ifAvailable: true }, lock => {
        if (!lock) throw Error('group-in-use');
        return new Promise<void>(unlock => resolve(unlock));
      }).catch(reject);
    });
  }
  const owner = await acquire(name);
  if (!owner) throw Error('group-in-use');
  owner.onclose = lost;
  return () => owner.close();
}
