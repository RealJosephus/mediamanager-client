// @ts-check
import { isManagementIdentity } from './media-browser-auth.mjs';

/**
 * Keep original files on the authenticated server. A playback URL may target a
 * different origin, a filtered representation, a live tuner or an encoder.
 * @param {{root: string | URL, userId: string, transport: typeof fetch, token(): string,
 *   allowed(): boolean, isId(id: string): boolean, headers(token: string): Record<string, string>,
 *   verify(itemId: string, file: string, versionId: string, mediaSourceId?: string, signal?: AbortSignal): Promise<void>,
 *   target?(key: string): { file: string, source?: string }}} options
 */
export function originalDownloads(options) {
  /** @param {string} itemId @param {string} versionId @param {string} [mediaSourceId] @param {AbortSignal} [signal] */
  async function authorize(itemId, versionId, mediaSourceId, signal) {
    const token = options.token();
    if (!token || !options.allowed() || isManagementIdentity(options.userId) || typeof itemId !== 'string'
      || typeof versionId !== 'string' || !options.isId(itemId)) throw Error('forbidden');
    const { file, source } = options.target?.(versionId) ?? { file: versionId, source: undefined };
    if (!options.isId(file) || source !== undefined && !options.isId(source)) throw Error('forbidden');
    try { await options.verify(itemId, file, versionId, mediaSourceId ?? source, signal); }
    catch (error) { signal?.throwIfAborted(); throw error; }
    signal?.throwIfAborted();
    if (options.token() !== token || !options.allowed()) throw Error('forbidden');
    const url = new URL('Items/' + encodeURIComponent(file) + '/Download', options.root);
    if (source !== undefined) url.searchParams.set('mediaSourceId', source);
    return { url: url.href, headers: options.headers(token) };
  }
  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['downloadSource']>} */
  const downloadSource = (itemId, versionId, mediaSourceId) => authorize(itemId, versionId, mediaSourceId);
  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['openDownload']>} */
  const openDownload = async (itemId, versionId, { resume, signal, mediaSourceId }) => {
    signal.throwIfAborted();
    const grant = await authorize(itemId, versionId, mediaSourceId, signal);
    signal.throwIfAborted();
    const headers = new Headers(grant.headers);
    if (resume) {
      headers.set('Range', 'bytes=' + resume.offset + '-');
      headers.set('If-Range', resume.validator);
    }
    return options.transport(new URL(grant.url), {
      headers, signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    });
  };
  return { downloadSource, openDownload };
}
