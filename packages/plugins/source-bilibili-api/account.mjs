import { queryKey, signedQuery } from './query.mjs';

export const api = 'https://api.bilibili.com';
const passport = 'https://passport.bilibili.com';
const qr = passport + '/x/passport-login/web/qrcode/';

async function read(context, url, signal, sessionCookies, guest = false) {
  if (signal?.aborted || context.signal?.aborted) throw Error('closed');
  const response = await (context.fetch ?? fetch)(url, {
    signal, redirect: 'error', headers: { accept: 'application/json', 'user-agent': 'MediaManager/' + context.appVersion },
    ...(sessionCookies && { sessionCookies }),
  });
  if (response.status === 401) throw Error('unauthorized');
  if (response.status === 403 || response.status === 412) throw Error('forbidden');
  if (!response.ok) throw Error('request');
  const payload = await response.json();
  if (payload?.code !== 0 && !(guest && payload?.code === -101)) {
    if (payload?.code === -101) throw Error('unauthorized');
    if ([-102, -104, -403, -412, -352, -404, 87007].includes(payload?.code)) throw Error('forbidden');
    throw Error('response');
  }
  if (!payload.data || typeof payload.data !== 'object') throw Error('response');
  return payload.data;
}

function credentials(callback) {
  // Extract only the documented session fields. Never visit the cross-domain callback.
  const link = new URL(callback);
  if (![passport, 'https://passport.biligame.com'].includes(link.origin) || link.username || link.password
    || link.pathname !== '/crossDomain' || link.hash) throw Error('response');
  const cookies = {};
  for (const name of ['DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'bili_jct']) {
    const values = link.searchParams.getAll(name);
    if (values.length !== 1 || !values[0] || values[0].length > 4096) throw Error('response');
    cookies[name] = encodeURIComponent(values[0]);
  }
  if (!/^[1-9]\d*$/.test(cookies.DedeUserID)) throw Error('response');
  return cookies;
}

export async function pair(values, context, open) {
  const challenge = await read(context, qr + 'generate', context.signal);
  let key = challenge.qrcode_key;
  const target = new URL(challenge.url);
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(key) || target.origin !== passport
    || target.username || target.password || target.hash || target.pathname !== '/h5-app/passport/login/scan'
    || target.searchParams.getAll('qrcode_key').length !== 1 || target.searchParams.get('qrcode_key') !== key) throw Error('response');
  const expiresAtMs = Date.now() + 180000;
  let polling = false;
  return {
    code: '', qrUrl: target.href, expiresAtMs, pollIntervalMs: 2000,
    dispose() { key = undefined; },
    async poll(signal) {
      if (polling) throw Error('request');
      if (!key || Date.now() >= expiresAtMs) throw Error('device-sign-in-expired');
      polling = true;
      try {
        const status = await read(context, qr + 'poll?qrcode_key=' + key, signal);
        if (!key || signal.aborted) throw Error('device-sign-in-cancelled');
        if ([86101, 86090].includes(status.code)) return;
        if (status.code === 86038) {
          key = undefined;
          throw Error('device-sign-in-expired');
        }
        if (status.code !== 0) throw Error('response');
        key = undefined;
        return await open(values, context, credentials(status.url), signal);
      } finally { polling = false; }
    },
  };
}

export async function account(context, previous, signal) {
  const cookies = { ...previous };
  if (!cookies.buvid3) {
    const ids = await read(context, api + '/x/frontend/finger/spi', signal);
    if (typeof ids.b_3 !== 'string' || !ids.b_3) throw Error('response');
    cookies.buvid3 = ids.b_3;
    if (ids.b_4) cookies.buvid4 = ids.b_4;
  }
  let key, validUntil, pending, closed = false;
  async function navigate(signal) {
    const nav = await read(context, api + '/x/web-interface/nav', signal, cookies, !cookies.SESSDATA);
    if (cookies.SESSDATA ? !nav.isLogin || String(nav.mid) !== cookies.DedeUserID : nav.isLogin !== false) {
      throw Error('unauthorized');
    }
    key = queryKey(nav.wbi_img);
    validUntil = Date.now() + 3600000;
    return nav;
  }
  const nav = await navigate(signal);
  return {
    cookies, userId: cookies.DedeUserID, username: nav.uname,
    close() {
      closed = true;
      for (const name of Object.keys(cookies)) delete cookies[name];
    },
    async request(path, params, signed = false, owner) {
      if (closed || owner?.aborted) throw Error('closed');
      if (signed && Date.now() >= validUntil) {
        pending ??= navigate(context.signal).finally(() => { pending = undefined; });
        await pending;
      }
      if (closed || owner?.aborted) throw Error('closed');
      const query = signed ? signedQuery(key, params) : new URLSearchParams(params).toString();
      const signal = owner && context.signal ? AbortSignal.any([owner, context.signal]) : owner ?? context.signal;
      const result = await read(context, api + path + '?' + query, signal, cookies);
      if (closed || signal?.aborted) throw Error('closed');
      return result;
    },
  };
}
