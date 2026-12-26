// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceDeviceSignIn} Challenge */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSession} Session */
/** @typedef {{ AccessToken: string, User: { Id: string, ServerId?: string }, ServerId?: string,
 * SessionInfo?: { DeviceId?: string, ServerId?: string } }} Login */

/** @param {unknown} reason */
const statusOf = reason => /** @type {{status?: number}} */ (reason)?.status;

/** @param {AbortSignal} [signal] */
function bounded(signal) {
  if (signal?.aborted) throw Error('device-sign-in-cancelled');
  const timeout = AbortSignal.timeout(20_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** @param {Request} request @param {string} [target] @returns {NonNullable<Session['approveDeviceSignIn']>} */
export function approveQuickConnect(request, target) {
  return async (input, signal) => {
    const code = input.replace(/\s/gu, '');
    if (!/^\d{6}$/.test(code)) throw Error('invalid-device-code');
    try {
      const query = new URLSearchParams({ code });
      if (target !== undefined) query.set('userId', target);
      const response = await request('QuickConnect/Authorize?' + query, {
        method: 'POST', signal: bounded(signal),
      });
      const approved = await response.json();
      if (signal?.aborted) throw Error('device-sign-in-cancelled');
      if (approved !== true) throw Error('invalid-device-code');
    } catch (error) {
      if (signal?.aborted) throw Error('device-sign-in-cancelled');
      if (statusOf(error) === 404) throw Error('invalid-device-code');
      throw error;
    }
  };
}

/** @typedef {{ Id?: string, Name?: string, ServerId?: string, Policy?: { IsDisabled?: boolean, IsAdministrator?: boolean } }} Account */
/** @typedef {ReturnType<typeof import('./localize.mjs').localize>} Translate */

// Keep the target entirely in the reviewed account form. In particular a
// normal approval by the signed-in user never accepts a caller-selected ID.
/** @param {Request} request @param {string} serverId @param {(version: unknown) => boolean} supported */
export function accountApprovals(request, serverId, supported) {
  /** @param {string} id @param {Account} user @param {AbortSignal} [signal] */
  async function available(id, user, signal) {
    if (!serverId || !adminGuid.test(id) || /^0+$/u.test(id.replace(/-/gu, ''))
      || user?.Id?.toLowerCase().replace(/-/gu, '') !== id.toLowerCase().replace(/-/gu, '')
      || !user.Name || user.ServerId !== serverId || user.Policy?.IsDisabled !== false
      || typeof user.Policy.IsAdministrator !== 'boolean') return false;
    const options = { cache: /** @type {const} */ ('no-store'), signal: bounded(signal) };
    const info = await (await request('System/Info', options)).json();
    if (info?.Id !== serverId) throw Error('configuration-changed');
    // Older servers can ignore userId and authorize the operator instead.
    if (!supported(info.Version)) return false;
    const config = await (await request('System/Configuration', options)).json();
    return config?.QuickConnectAvailable === true;
  }
  return {
    /** @param {string} id @param {Account} user @param {Translate} tr
     * @returns {Promise<import('../plugin-sdk/src/index.ts').UiSchemaSection | undefined>} */
    async section(id, user, tr) {
      if (!user.Name || !await available(id, user)) return;
      const name = user.Name;
      const confirm = user.Policy?.IsAdministrator
        ? tr('Allow this device to sign in as {name} and administer the server? Only approve a code from a device you trust.', { name })
        : tr('Allow this device to sign in as {name}? Only approve a code from a device you trust.', { name });
      return { id: 'deviceApproval', title: tr('Approve a sign-in code'), fields: [
        { id: 'signInCode', kind: 'secret', label: tr('Six-digit code on the other device'), required: true },
        { ...action('approveAccountSignIn', tr('Approve sign-in'), confirm), cancellable: true },
      ] };
    },
    /** @param {string} id @param {Account} prior @param {unknown} code @param {Translate} tr
     * @param {() => void} consume @param {import('./media-browser-admin.mjs').ReviewConfiguration} [review]
     * @param {AbortSignal} [signal] @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
    async approve(id, prior, code, tr, consume, review, signal) {
      const invalid = tr('The server did not accept this sign-in code.');
      if (typeof code !== 'string' || code.length > 256 || !/^\d{6}$/u.test(code.replace(/\s/gu, ''))) {
        return { outcome: 'blocked', message: tr('Enter the six-digit code shown on the other device.') };
      }
      const path = 'Users/' + id;
      const selected = await review?.(path, signal);
      const user = selected?.document ?? await (await request(path, { cache: 'no-store', signal: bounded(signal) })).json();
      if (!user || prior.Name !== user.Name || prior.ServerId !== user.ServerId ||
        JSON.stringify(prior.Policy) !== JSON.stringify(user.Policy) || !await available(id, user, signal)) {
        throw Error('configuration-changed');
      }
      if (signal?.aborted) throw Error('device-sign-in-cancelled');
      consume();
      try {
        await approveQuickConnect(selected?.write ?? request, id)(code, signal);
        return { outcome: 'completed', message: tr('Sign-in approved for {name}.', { name: user.Name }) };
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid-device-code') {
          return { outcome: 'blocked', message: invalid, refresh: true };
        }
        throw error;
      }
    },
  };
}

/** @param {Request} request @param {(login: Login) => Promise<Session>} open
 * @param {AbortSignal} [signal] @returns {Promise<Challenge>} */
export async function beginQuickConnect(request, open, signal) {
  let initial;
  try {
    initial = await (await request('QuickConnect/Initiate', { method: 'POST', signal: bounded(signal) })).json();
  } catch (error) {
    if (signal?.aborted) throw Error('device-sign-in-cancelled');
    if (statusOf(error) === 401 || statusOf(error) === 404) throw Error('device-sign-in-unavailable');
    throw error;
  }
  if (signal?.aborted) throw Error('device-sign-in-cancelled');
  const { Code: code, Secret: secret, DeviceId: device } = initial ?? {};
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof secret !== 'string' || !secret) throw Error('response');
  const expiresAtMs = Date.now() + 10 * 60_000;
  const lifetime = new AbortController();
  let redeemed = false;
  /** @param {AbortSignal} polling */
  function check(polling) {
    if (lifetime.signal.aborted || polling.aborted) throw Error('device-sign-in-cancelled');
    if (redeemed || Date.now() >= expiresAtMs) throw Error('device-sign-in-expired');
  }
  return {
    code, expiresAtMs, pollIntervalMs: 3000,
    dispose() { lifetime.abort(); },
    async poll(polling) {
      check(polling);
      const active = AbortSignal.any([lifetime.signal, polling]);
      try {
        const query = new URLSearchParams({ secret });
        const status = await (await request('QuickConnect/Connect?' + query, { signal: bounded(active) })).json();
        check(polling);
        if (status?.Secret != null && status.Secret !== secret || status?.Code != null && status.Code !== code ||
          device && status?.DeviceId != null && status.DeviceId !== device) throw Error('response');
        if (status?.Authenticated === false) return;
        if (status?.Authenticated !== true) throw Error('response');
        redeemed = true;
        const login = await (await request('Users/AuthenticateWithQuickConnect', {
          method: 'POST', body: JSON.stringify({ Secret: secret }), signal: bounded(active),
        })).json();
        if (active.aborted) throw Error('device-sign-in-cancelled');
        if (!login?.AccessToken || !login.User?.Id || device && login.SessionInfo?.DeviceId != null
            && device !== login.SessionInfo.DeviceId) throw Error('response');
        return open(login);
      } catch (error) {
        if (active.aborted) throw Error('device-sign-in-cancelled');
        if (statusOf(error) === 404) throw Error('device-sign-in-expired');
        throw error;
      }
    },
  };
}
