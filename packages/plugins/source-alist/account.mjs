const pageSize = 256;
const limit = 16 * 1024 * 1024;

export async function digest(context, text) {
  const bytes = new TextEncoder().encode(text);
  const hash = context.sha256 ? await context.sha256(bytes) : new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function address(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw Error();
    return url.href.replace(/\/+$/, '') + '/';
  } catch { throw Error('address'); }
}

function name(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\/\\\x00-\x1f\x7f]/.test(value)) throw Error('response');
  return value;
}

function absolute(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw Error('address');
  return path === '/' ? path : '/' + path.slice(1).split('/').map(name).join('/');
}

function join(parent, path) {
  return parent === '/' ? path : path === '/' ? parent : parent + path;
}

export async function readText(response, maximum = limit) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('response');
  const chunks = [];
  let size = 0;
  try {
    if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > maximum) throw Error('response');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw Error('size');
      chunks.push(value);
    }
    const data = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) { data.set(chunk, at); at += chunk.byteLength; }
    return new TextDecoder().decode(data);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

function object(parent, row) {
  if (typeof row?.is_dir !== 'boolean') throw Error('response');
  const file = name(row.name);
  const path = join(parent, '/' + file);
  const entry = { path, name: file, kind: row.is_dir ? 'directory' : 'file' };
  if (Number.isSafeInteger(row.size) && row.size >= 0) entry.size = row.size;
  else if (!row.is_dir && row.size !== -1) throw Error('response');
  if (typeof row.modified === 'string' && !row.modified.startsWith('0001-') && Number.isFinite(Date.parse(row.modified)))
    entry.modifiedAt = row.modified;
  const hashes = Object.entries(row.hash_info ?? {}).filter(([key, value]) => /^[a-z0-9_-]+$/i.test(key) &&
    typeof value === 'string' && /^[a-f0-9]{8,128}$/i.test(value)).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
  if (hashes.length || typeof row.created === 'string') entry.revision = JSON.stringify([row.created, hashes]);
  return { entry, sign: row.sign ?? '' };
}

function ticket(origin, path, sign) {
  const url = new URL('d' + path.split('/').map(encodeURIComponent).join('/'), origin);
  if (!sign) return { url: url.href };
  const match = typeof sign === 'string' && /^[\w+\/-]+={0,2}:(\d+)$/.exec(sign);
  if (!match) throw Error('response');
  url.searchParams.set('sign', sign);
  const expiresAtMs = Number(match[1]) * 1000;
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs && expiresAtMs <= Date.now()) throw Error('request');
  return { url: url.href, ...expiresAtMs && { expiresAtMs } };
}

export async function account(context, values) {
  const saved = values ? undefined : JSON.parse(await context.storage.get('session') ?? 'null');
  if (!values && !saved) throw Error('unauthorized');
  const origin = address(context.address ?? values?.address ?? saved.origin);
  if (values && address(values.address) !== origin || saved && origin !== saved.origin) throw Error('address');
  const root = absolute((values ?? saved).root || '/');
  const password = (values ?? saved).folderPassword ?? '';
  if (typeof password !== 'string') throw Error('response');
  const send = context.fetch ?? fetch;
  let token = saved?.token;
  async function request(route, body, signal) {
    const response = await send(origin + 'api/' + route, {
      method: body ? 'POST' : 'GET', signal, redirect: 'error',
      headers: { Accept: 'application/json', ...token && { Authorization: token }, ...body && { 'Content-Type': 'application/json' } },
      ...body && { body: JSON.stringify(body) },
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw Error(response.status === 401 ? 'unauthorized' : 'forbidden');
    }
    const result = JSON.parse(await readText(response));
    if (result?.code === 403) throw Error('forbidden');
    if (result?.code === 401 || result?.code === 402 || route === 'auth/login/hash' && result?.code === 400) throw Error('unauthorized');
    if (result?.code !== 200) throw Error('response');
    return result.data;
  }
  if (values) {
    if (!values.username || typeof values.password !== 'string' || !values.password) throw Error('unauthorized');
    const login = await request('auth/login/hash', { username: values.username,
      password: await digest(context, values.password + '-https://github.com/alist-org/alist'),
      otp_code: values.otp ?? '' }, context.signal);
    token = login?.token;
  }
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw Error('unauthorized');

  async function identity(signal) {
    const user = await request('me', undefined, signal);
    if (!Number.isSafeInteger(user?.id) || user.id < 1 || typeof user.username !== 'string' || !user.username ||
      ![0, 2].includes(user.role) || user.disabled !== false) throw Error('unauthorized');
    return { userId: String(user.id), username: user.username, base: absolute(user.base_path || '/') };
  }
  const page = (path, number, perPage, signal) => request('fs/list',
    { path: join(root, path), password, page: number, per_page: perPage, refresh: false }, signal);
  async function verify() {
    const who = await identity(context.signal);
    const same = other => who.userId === other.userId && who.base === other.base && who.username === other.username;
    if (saved && !same(saved) || values && who.username !== values.username) throw Error('unauthorized');
    const first = await page('/', 1, 1, context.signal);
    if (!Number.isSafeInteger(first?.total) || first.total < 0) throw Error('response');
    const serverId = await digest(context, origin);
    if (context.signal?.aborted) throw Error('closed');
    if (values) await context.storage.set('session', JSON.stringify({ origin, ...who, root, folderPassword: password, token }));
    return { who, same, serverId };
  }
  const { who, same, serverId } = await verify().catch(async error => {
    // A failed restoration can leave an existing session usable on the server.
    if (values) await request('auth/logout', undefined, AbortSignal.timeout(5000)).catch(() => {});
    throw error;
  });

  async function list(path, signal) {
    absolute(path);
    const rows = new Map();
    let total;
    for (let number = 1; ; number++) {
      const data = await page(path, number, pageSize, signal);
      total ??= data?.total;
      if (!Number.isSafeInteger(total) || total < 0 || data?.total !== total) throw Error('configuration-changed');
      const items = data.content ?? (total === 0 ? [] : undefined);
      if (!Array.isArray(items) || items.length !== Math.min(pageSize, total - rows.size)) throw Error('configuration-changed');
      for (const item of items) {
        const row = object(path, item);
        if (rows.has(row.entry.path)) throw Error('configuration-changed');
        rows.set(row.entry.path, row);
      }
      if (rows.size === total) break;
    }
    // A changed mount must never be combined with old per-file signatures.
    if (!same(await identity(signal))) throw Error('unauthorized');
    return rows;
  }
  return { serverId, serverName: new URL(origin).host, address: origin, userId: who.userId, username: who.username, list,
    scope: JSON.stringify([serverId, who.userId, who.base, root]),
    authorize(row) { return ticket(origin, join(who.base, join(root, row.entry.path)), row.sign); },
    async read(url, signal) { return readText(await send(url, { signal, redirect: 'error' })); },
    async logout() { await request('auth/logout'); },
  };
}
