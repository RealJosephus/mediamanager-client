// @ts-check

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

/** @param {Request} request @returns {NonNullable<Session['approveDeviceSignIn']>} */
export function approveQuickConnect(request) {
  return async (input, signal) => {
    const code = input.replace(/\s/gu, '');
    if (!/^\d{6}$/.test(code)) throw Error('invalid-device-code');
    try {
      const response = await request('QuickConnect/Authorize?' + new URLSearchParams({ code }), {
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
