// @ts-check

/** @typedef {Pick<import('../../plugin-sdk/src/index.ts').ScopedStorage, 'get' | 'set'>} Storage */
/** @typedef {{ ok: true, value: any } | { ok: false, error: unknown }} Result */
/** @typedef {{ result: Promise<Result>, settled: boolean }} Flight */
const lifetime = 24 * 60 * 60 * 1000;
const maxLength = 96 * 1024;
const grace = 250;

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
  /** @type {Map<string, Flight>} */
  const pending = new Map();

  /** @param {string} slot @param {string} key @param {(value: any) => boolean} valid */
  async function lookup(slot, key, valid) {
    try {
      const raw = await storage.get(slot);
      if (!raw || raw.length > maxLength) return;
      const row = JSON.parse(raw);
      const age = Date.now() - row.time;
      if (row.key === key && Number.isSafeInteger(row.time) && age >= 0 && age <= lifetime && valid(row.data)) return row.data;
    } catch { /* Corrupt or unavailable local storage cannot block live discovery. */ }
  }

  /** @param {string} slot @param {string} key @param {Result} result */
  async function persist(slot, key, result) {
    if (!active()) return;
    if (result.ok) {
      const raw = JSON.stringify({ key, time: Date.now(), data: result.value });
      if (raw.length <= maxLength && !raw.includes(credential)) {
        await storage.set(slot, raw);
        return;
      }
    } else if (transient(result.error)) return;
    // Do not resurrect a revoked, missing, oversized or malformed result on a later outage.
    const raw = await storage.get(slot);
    if (active() && raw && JSON.parse(raw)?.key === key) await storage.set(slot, '');
  }

  /**
   * Always start a network read. A visible revisit gets a fast new result directly. A slow
   * read keeps running once in the background after a valid snapshot is returned.
   * @template T
   * @param {readonly (string | number)[]} query
   * @param {() => Promise<T>} read
   * @param {(value: any) => boolean} valid
   * @returns {Promise<T>}
   */
  async function load(query, read, valid) {
    if (!active()) throw Error('closed');
    const key = JSON.stringify([generation, ...query]);
    const slot = bucket(key);
    let flight = pending.get(key);
    if (!flight) {
      /** @returns {Promise<Result>} */
      async function update() {
        /** @type {Result} */
        let result;
        try {
          const value = await read();
          if (!valid(value)) throw Error('response');
          result = { ok: true, value };
        } catch (error) { result = { ok: false, error }; }
        if (flight) flight.settled = true;
        await persist(slot, key, result).catch(() => undefined);
        return result;
      }
      flight = { result: update().finally(() => pending.delete(key)), settled: false };
      pending.set(key, flight);
    }
    const live = flight.result;
    const previous = lookup(slot, key, valid);
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      const delayed = new Promise(resolve => { timer = setTimeout(resolve, grace); });
      const stale = Promise.all([previous, delayed]).then(/** @returns {Promise<Result> | Result} */ ([value]) =>
        flight?.settled || value === undefined ? live : { ok: true, value });
      const result = await Promise.race([live, stale]);
      if (!active()) throw Error('closed');
      if (result.ok) return result.value;
      if (transient(result.error)) {
        const value = await previous;
        if (value !== undefined && active()) return value;
      }
      throw result.error;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  return { load, close() { closed = true; pending.clear(); } };
}
