// @ts-check
export const clientName = 'MediaManager';

/**
 * A saved token can outlive a role, a display name or a DVR grant. Verify
 * the current account before constructing commands or feed subscriptions.
 * The response may contain a profile PIN. Retain only the name and policy.
 * @template {{ Id: string, Name?: string, Policy?: Record<string, any> }} T
 * @param {(path: string, init?: import('../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<Response>} request
 * @param {T} user @param {string | undefined} server
 * @param {string} [path] @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
export async function restoreUserAccess(request, user, server, path = 'Users/Me', signal) {
  if (isManagementIdentity(user.Id)) return user;
  const restricted = () => ({ ...user, Policy: {
    ...user.Policy, IsAdministrator: false, EnableSubtitleManagement: false, EnableSubtitleDownloading: false,
    EnableLyricManagement: undefined, EnableContentDeletion: false, EnableContentDeletionFromFolders: [],
    EnableLiveTvManagement: false, SyncPlayAccess: 'None',
  } });
  if (!server) return restricted();
  let current;
  try {
    current = await (await request(path, {
      timeoutMs: 5000, signal: signal && AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })).json();
  } catch (reason) {
    if (signal || reason instanceof Error && ['unauthorized', 'forbidden'].includes(reason.message)) throw reason;
    // Keep an offline profile available without restoring privileged controls.
    return restricted();
  }
  if (current?.Id !== undefined && current.Id !== user.Id ||
      current?.ServerId !== undefined && current.ServerId !== server) throw new Error('identity-mismatch');
  if (current?.Policy?.IsDisabled === true) throw new Error('unauthorized');
  if (!current?.Id || !current.ServerId || !current.Policy || typeof current.Policy !== 'object' ||
      Array.isArray(current.Policy) || typeof current.Policy.IsAdministrator !== 'boolean') return restricted();
  return { ...user, Name: typeof current.Name === 'string' && current.Name.trim() ? current.Name : user.Name,
    Policy: current.Policy };
}

// Only compare grants consumed by account-bound commands. Login timestamps,
// artwork and unrelated user preferences must not replace a playing session.
const policyFields = [
  'IsAdministrator', 'EnableSubtitleManagement', 'EnableSubtitleDownloading', 'EnableLyricManagement', 'EnableCollectionManagement',
  'EnableLiveTvAccess', 'EnableLiveTvManagement', 'SyncPlayAccess', 'EnableUserPreferenceAccess',
  'EnableContentDeletion', 'EnableContentDeletionFromFolders', 'EnableContentDownloading', 'EnableMediaPlayback',
  'EnableAudioPlaybackTranscoding', 'EnablePlaybackRemuxing', 'EnableVideoPlaybackTranscoding',
  'EnableRemoteControlOfOtherUsers', 'EnableSharedDeviceControl', 'EnableAllDevices', 'EnabledDevices',
  'EnableRemoteAccess', 'RemoteClientBitrateLimit',
];

// Each list is an unordered set. A changed order from a dashboard round trip
// must not stop playback, but replacing one allowed library with another must.
const restrictions = ['EnabledFolders', 'BlockedMediaFolders', 'ExcludedSubFolders', 'EnabledChannels', 'BlockedChannels',
  'AllowedTags', 'BlockedTags', 'BlockUnratedItems'];

/** @param {Record<string, any> | undefined} policy */
function visibility(policy) {
  const schedules = Array.isArray(policy?.AccessSchedules) ? policy.AccessSchedules : [];
  return JSON.stringify([
    policy?.EnableAllFolders ?? true, policy?.EnableAllChannels ?? true,
    policy?.MaxParentalRating, policy?.MaxParentalSubRating, policy?.IsAdministrator ?? false,
    ...restrictions.map(key => Array.isArray(policy?.[key]) ? [...new Set(policy[key])].sort() : []),
    schedules.map(row => JSON.stringify([row?.DayOfWeek, row?.StartHour, row?.EndHour])).sort(),
  ]);
}

/** A stable digest allows an authorized cold launch to reuse the identity
 * index without disclosing library IDs or moderation rules to the host.
 * @param {Record<string, any> | undefined} policy
 */
export function catalogScope(policy) {
  const scope = visibility(policy);
  /** @param {Pick<import('../plugin-sdk/src/index.ts').SourcePluginConnectContext, 'sha256'>} context */
  return async context => {
    const bytes = new TextEncoder().encode(scope);
    const hash = context.sha256 ? await context.sha256(bytes) : new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  };
}

/** @param {Record<string, any> | undefined} policy */
function grants(policy) {
  return JSON.stringify(policyFields.map(key => {
    const value = policy?.[key];
    // Login may omit the administrator flag for regular users. The explicit
    // false on reconnect grants the same capabilities and keeps their room.
    if (key === 'IsAdministrator') return value ?? false;
    return Array.isArray(value) ? [...value].sort() : value;
  }));
}

/**
 * @param {Parameters<typeof restoreUserAccess>[0]} request
 * @param {Parameters<typeof restoreUserAccess>[1]} user
 * @param {string | undefined} server
 * @param {string} [path]
 * @returns {import('../plugin-sdk/src/index.ts').SourceSession['reviewAccess']}
 */
export function accessReview(request, user, server, path) {
  if (!server || isManagementIdentity(user.Id)) return;
  const baseline = grants(user.Policy);
  const catalog = visibility(user.Policy);
  return async signal => {
    const current = await restoreUserAccess(request, user, server, path, signal);
    if (visibility(current.Policy) !== catalog) return { reload: true, username: current.Name, catalogChanged: true };
    return { reload: grants(current.Policy) !== baseline, username: current.Name };
  };
}

/** @param {string} deviceId @param {string} version @param {string} [deviceName] @param {string} [name] */
export function authorizationHeader(deviceId, version, deviceName = clientName, name = clientName) {
  if (typeof version !== 'string' || !version.trim()) throw new Error('request');
  return 'MediaBrowser Client="' + name + '", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
}

/** @param {{ Id: string, Policy?: { EnableMediaPlayback?: boolean } }} user */
export function requirePlayback(user) {
  if (user.Policy?.EnableMediaPlayback === false || /^0+$/.test(user.Id.replace(/-/g, ''))) throw new Error('forbidden');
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
