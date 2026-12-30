// @ts-check

/** @typedef {Pick<import('../../plugin-sdk/src/index.ts').ScopedStorage, 'get' | 'set'>} Storage */
/** @typedef {{ ok: true, value: any } | { ok: false, error: unknown }} Result */
/** @template T @typedef {{ result: Promise<T>, controller: AbortController, readers: number, settled: boolean }} Flight */
const lifetime = 24 * 60 * 60 * 1000;
const maxLength = 96 * 1024;
const grace = 250;

// Each tab or rail owns its wait. Stop a shared transport only when the last
// consumer cancels, including a refresh still running after a cache hit.
/**
 * @template T
 * @param {Map<string, Flight<T>>} pending
 * @param {string} key
 * @param {(signal: AbortSignal, settled: () => void) => Promise<T>} read
 * @param {AbortSignal} [owner]
 */
export function shareRead(pending, key, read, owner) {
  owner?.throwIfAborted();
  let flight = pending.get(key);
  if (!flight) {
    const controller = new AbortController();
    const result = read(controller.signal, () => { if (flight) flight.settled = true; });
    flight = { controller, readers: 0, settled: false, result: result.finally(() => {
      if (pending.get(key) === flight) pending.delete(key);
    }) };
    pending.set(key, flight);
  }
  const current = flight;
  current.readers++;
  if (!owner) return current;
  /** @type {Promise<T>} */
  const result = new Promise((resolve, reject) => {
    function cancel() {
      if (--current.readers === 0) {
        if (pending.get(key) === current) pending.delete(key);
        current.controller.abort();
      }
      reject(owner?.reason ?? Error('aborted'));
    }
    const done = () => owner.removeEventListener('abort', cancel);
    current.result.then(value => { done(); resolve(value); }, error => { done(); reject(error); });
    if (owner.aborted) cancel();
    else owner.addEventListener('abort', cancel, { once: true });
  });
  return { result, get settled() { return current.settled; } };
}

// Direct mapping bounds storage even on hosts without enumeration or transactions.
// A collision can only evict an entry. Every read also compares the full logical key.
/** @param {string} key */
function bucket(key) {
  let slot = 0;
  for (let i = 0; i < key.length; i++) slot = (Math.imul(slot, 31) + key.charCodeAt(i)) >>> 0;
  return 'catalog.v1.' + (slot % 128);
}

/** @param {unknown} reason */
function transient(reason) {
  if (!(reason instanceof Error) || reason.message !== 'request') return false;
  const status = 'status' in reason ? Number(reason.status) : 0;
  return !status || status === 408 || status === 429 || status >= 500;
}

/**
 * The caller supplies only normalized metadata and public identifiers. A fresh connection
 * has a new generation even if the user reuses a slot with a different token or API mirror.
 * @param {Storage} storage
 * @param {string} generation
 * @param {string} credential
 * @param {AbortSignal} [signal]
 */
export function discoveryCache(storage, generation, credential, signal) {
  let closed = false;
  const active = () => !closed && !signal?.aborted;
  /** @type {Map<string, Flight<Result>>} */
  const pending = new Map();
  // Storage calls may cross a native bridge. Cancelling a request cannot
  // withdraw a write that has already been handed to SQLite. Order access
  // to that bucket only, leaving other titles and all network reads free.
  /** @type {Map<string, Promise<void>>} */
  const writing = new Map();

  /** @param {string} slot @param {string} key @param {(value: any) => boolean} valid */
  async function lookup(slot, key, valid) {
    try {
      if (writing.has(slot)) await writing.get(slot);
      const raw = await storage.get(slot);
      if (!raw || raw.length > maxLength) return;
      const row = JSON.parse(raw);
      const age = Date.now() - row.time;
      if (row.key === key && Number.isSafeInteger(row.time) && age >= 0 && age <= lifetime && valid(row.data)) {
        return { value: row.data, raw };
      }
    } catch { /* Corrupt or unavailable local storage cannot block live discovery. */ }
  }

  /** @param {string} slot @param {string} key @param {Result} result @param {AbortSignal} request
   * @param {ReturnType<typeof lookup>} snapshot */
  async function persist(slot, key, result, request, snapshot) {
    if (!active() || request.aborted) return;
    if (result.ok) {
      const raw = JSON.stringify({ key, time: Date.now(), data: result.value });
      if (raw.length <= maxLength && !raw.includes(credential)) {
        await storage.set(slot, raw);
        if (request.aborted && active()) {
          const previous = await snapshot;
          const current = await storage.get(slot);
          if (current === raw && active()) await storage.set(slot, previous?.raw ?? '');
        }
        return;
      }
    } else if (transient(result.error)) return;
    // Do not resurrect a revoked, missing, oversized or malformed result on a later outage.
    const raw = await storage.get(slot);
    if (active() && !request.aborted && raw && JSON.parse(raw)?.key === key) await storage.set(slot, '');
  }

  /** @param {string} slot @param {string} key @param {Result} result @param {AbortSignal} request
   * @param {ReturnType<typeof lookup>} snapshot */
  async function save(slot, key, result, request, snapshot) {
    const prior = writing.get(slot);
    const write = () => persist(slot, key, result, request, snapshot);
    const current = (prior ? prior.then(write) : write()).catch(() => undefined);
    writing.set(slot, current);
    try { await current; }
    finally { if (writing.get(slot) === current) writing.delete(slot); }
  }

  /**
   * Always start a network read. A visible revisit gets a fast new result directly. A slow
   * read keeps running once in the background after a valid snapshot is returned.
   * @template T
   * @param {readonly (string | number)[]} query
   * @param {(signal: AbortSignal) => Promise<T>} read
   * @param {(value: any) => boolean} valid
   * @param {AbortSignal} [owner]
   * @returns {Promise<T>}
   */
  async function load(query, read, valid, owner) {
    if (!active()) throw Error('closed');
    owner?.throwIfAborted();
    const key = JSON.stringify([generation, ...query]);
    const slot = bucket(key);
    const snapshot = lookup(slot, key, valid);
    const flight = shareRead(pending, key, async (request, settled) => {
      /** @type {Result} */
      let result;
      try {
        const value = await read(request);
        if (!valid(value)) throw Error('response');
        result = { ok: true, value };
      } catch (error) { result = { ok: false, error }; }
      settled();
      await save(slot, key, result, request, snapshot);
      return result;
    }, owner);
    const live = flight.result;
    const previous = snapshot.then(row => row?.value);
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      const delayed = new Promise(resolve => { timer = setTimeout(resolve, grace); });
      const stale = Promise.all([previous, delayed]).then(/** @returns {Promise<Result> | Result} */ ([value]) =>
        flight?.settled || value === undefined ? live : { ok: true, value });
      const result = await Promise.race([live, stale]);
      owner?.throwIfAborted();
      if (!active()) throw Error('closed');
      if (result.ok) return result.value;
      if (transient(result.error)) {
        const value = await previous;
        owner?.throwIfAborted();
        if (value !== undefined && active()) return value;
      }
      throw result.error;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  return { load, close() {
    closed = true;
    for (const flight of pending.values()) flight.controller.abort();
    pending.clear();
  } };
}
