// @ts-check
import client from '../../package.json' with { type: 'json' };

export const clientName = 'MediaManager';

/** @param {string} deviceId @param {string} [version] @param {string} [deviceName] @param {string} [name] */
export function authorizationHeader(deviceId, version = client.version, deviceName = clientName, name = clientName) {
  return 'MediaBrowser Client="' + name + '", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
}

/** @param {string} id */
export function isManagementIdentity(id) {
  return /^(?:0{32}|0{8}-(?:0{4}-){3}0{12})$/.test(id);
}

/**
 * An HTTP media source may already point at a signed CDN URL. Never send
 * the account token there, or interpret a filesystem path as a network URL.
 * @param {string} target @param {string} root
 * @param {(target: string, root: string) => URL} resolveRelative
 */
export function playbackAddress(target, root, resolveRelative) {
  const path = target.trim();
  if (!path || /[\\\x00-\x1f\x7f]/.test(path) || path.startsWith('//')) throw new Error('response');
  let url;
  try {
    url = /^https?:\/\//i.test(path) ? new URL(path) : resolveRelative(path, root);
  } catch { throw new Error('response'); }
  if (url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && url.origin !== new URL(root).origin)) throw new Error('response');
  return url;
}

/**
 * URL-only players need a token for unsigned, server-local API endpoints.
 * Preserve the original query bytes of supplied URLs, especially signatures.
 * @param {URL} url @param {string} root @param {'ApiKey' | 'api_key'} field @param {string} token
 */
export function authenticatePlayback(url, root, field, token) {
  if (url.username || url.password || url.hash) throw new Error('response');
  const base = new URL(root);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return url;
  const resource = url.pathname.slice(base.pathname.length);
  if (!/^(?:videos|audio|items|livetv)\//i.test(resource)) return url;
  for (const key of url.searchParams.keys()) {
    if (/^(?:api_?key|.*token|auth(?:orization|_key)?|sig(?:n|nature)?|key|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/i.test(key)) return url;
  }
  url.search += (url.search ? '&' : '') + field + '=' + encodeURIComponent(token);
  return url;
}
