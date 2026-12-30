// @ts-check

/** Preserve the per-request deadline even when a single caller owns several pages.
 * @param {(path: string, init?: import('../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<Response>} request
 * @param {string} path @param {AbortSignal} [owner] */
export async function readLibraryJson(request, path, owner) {
  if (owner?.aborted) throw Error('forbidden');
  const signal = owner && AbortSignal.any([owner, AbortSignal.timeout(20_000)]);
  const value = await (await request(path, signal ? { signal } : undefined)).json();
  if (owner?.aborted) throw Error('forbidden');
  return value;
}
