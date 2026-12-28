// @ts-check
import { isManagementIdentity } from './media-browser-auth.mjs';

/**
 * Keep original files on the authenticated server. A playback URL may target a
 * different origin, a filtered representation, a live tuner or an encoder.
 * @param {{root: string | URL, userId: string, transport: typeof fetch, token(): string,
 *   allowed(): boolean, isId(id: string): boolean, headers(token: string): Record<string, string>,
 *   target?(key: string): { file: string, source?: string }}} options
 */
export function originalDownloads(options) {
  /** @param {string} itemId @param {string} versionId */
  async function downloadSource(itemId, versionId) {
    const token = options.token();
    if (!token || !options.allowed() || isManagementIdentity(options.userId) || typeof itemId !== 'string'
      || typeof versionId !== 'string' || !options.isId(itemId)) throw Error('forbidden');
    const { file, source } = options.target?.(versionId) ?? { file: versionId, source: undefined };
    if (!options.isId(file) || source !== undefined && !options.isId(source)) throw Error('forbidden');
    const url = new URL('Items/' + encodeURIComponent(file) + '/Download', options.root);
    if (source !== undefined) url.searchParams.set('mediaSourceId', source);
    return { url: url.href, headers: options.headers(token) };
  }
  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['openDownload']>} */
  const openDownload = async (itemId, versionId, { resume, signal }) => {
    signal.throwIfAborted();
    const grant = await downloadSource(itemId, versionId);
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
