// @ts-check

/** @param {unknown} document @returns {string[]} */
export function deletionPaths(document) {
  const paths = /** @type {{Paths?: unknown}} */ (document)?.Paths;
  if (!Array.isArray(paths) || paths.some(value => typeof value !== 'string' || !value.trim() ||
    /[\x00-\x1f]|:\/\//.test(value))) throw new Error('response');
  return paths.slice();
}

/** @param {number} delay @param {AbortSignal} [signal] @returns {Promise<void>} */
export function waitForServerUpdate(delay, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('forbidden')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(new Error('forbidden'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

// Some servers acknowledge a write while the old item is still visible.
// Never replay a destructive request to resolve an uncertain outcome.
/** @param {() => Promise<Response>} read @param {AbortSignal} [signal] */
export async function verifyRemoval(read, signal) {
  for (const delay of [0, 100, 300, 900, 1800]) {
    if (delay) await waitForServerUpdate(delay, signal);
    try {
      const response = await read();
      if (response.status === 204 || response.status === 404) return;
      await response.arrayBuffer();
    } catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 404) return;
      throw error;
    }
  }
  throw new Error('configuration-changed');
}
