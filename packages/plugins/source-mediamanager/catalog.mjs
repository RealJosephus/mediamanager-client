// @ts-check

const pageSize = 40;
const guid = /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;

/** @param {string} address */
function serverRoot(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('address');
  }
  return url.href.replace(/\/*$/, '/');
}

/** @param {unknown} ticks */
function seconds(ticks) {
  const value = Number(ticks);
  return Number.isFinite(value) && value > 0 ? value / 10000000 : 0;
}

/**
 * @typedef {{ Id?: string, Name?: string, Type?: string, ProductionYear?: number,
 *   Overview?: string, RunTimeTicks?: number | string, UserData?: { PlaybackPositionTicks?: number | string } }} MovieDto
 * @param {MovieDto} item
 */
function movie(item) {
  if (!item || !guid.test(item.Id ?? '') || typeof item.Name !== 'string' || item.Type !== 'Movie') {
    throw new Error('response');
  }
  return {
    id: String(item.Id), title: item.Name, year: Number.isInteger(item.ProductionYear) ? item.ProductionYear : undefined,
    overview: typeof item.Overview === 'string' ? item.Overview : '',
    duration: seconds(item.RunTimeTicks), position: seconds(item.UserData?.PlaybackPositionTicks),
  };
}

/**
 * A signed-in source owns one server, one user's token and the reverse proxy base path.
 * @param {{ address: string, username: string, password: string, deviceId: string, version: string }} input
 */
export async function connectCatalog({ address, username, password, deviceId, version }) {
  const root = serverRoot(address);
  const client = 'MediaBrowser Client="MediaManager Web", Device="Web browser", DeviceId="' +
    encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
  let token = '';
  /** @param {string} path @param {RequestInit} [options] */
  async function request(path, options) {
    const headers = new Headers({ Authorization: token ? client + ', Token="' + token + '"' : client });
    if (options?.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL(path, root), {
      ...options, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request');
    return response;
  }
  const login = await (await request('Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: username, Pw: password }),
  })).json();
  if (typeof login.AccessToken !== 'string' || !/^[\w.-]+$/.test(login.AccessToken) ||
      typeof login.User?.Id !== 'string' || !guid.test(login.User.Id)) throw new Error('response');
  token = login.AccessToken;
  const items = 'Users/' + login.User.Id + '/Items';
  return {
    name: typeof login.User.Name === 'string' ? login.User.Name : username,
    /** @param {string} search @param {number} offset */
    async browse(search, offset) {
      const query = new URLSearchParams({
        IncludeItemTypes: 'Movie', Recursive: 'true', EnableUserData: 'true', EnableImages: 'false',
        SortBy: 'PremiereDate,SortName', SortOrder: 'Descending,Ascending', StartIndex: String(offset), Limit: String(pageSize),
      });
      if (search.trim()) query.set('SearchTerm', search.trim());
      const result = await (await request(items + '?' + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount) || result.TotalRecordCount < 0) {
        throw new Error('response');
      }
      const entries = /** @type {MovieDto[]} */ (result.Items).map(movie);
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} id */
    async details(id) {
      if (!guid.test(id)) throw new Error('response');
      return movie(await (await request(items + '/' + id)).json());
    },
    async signOut() {
      if (!token) return;
      try { await request('Sessions/Logout', { method: 'POST' }); }
      catch (reason) { if (!(reason instanceof Error && reason.message === 'unauthorized')) throw reason; }
      token = '';
    },
  };
}
