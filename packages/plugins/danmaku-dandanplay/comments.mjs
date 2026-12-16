// @ts-check
/** @typedef {import('../../plugin-sdk/src/index.ts').DanmakuComment} Comment */
/** @typedef {import('../../plugin-sdk/src/index.ts').DanmakuPlugin} Plugin */
/** @typedef {import('../../plugin-sdk/src/index.ts').DanmakuMatch} Match */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext} Context */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */

const xmlLimit = 16 * 1024 * 1024;
const replyLimit = 32 * 1024 * 1024;
const maxComments = 200000;

/** @param {string} p @param {unknown} message @param {string} source @param {boolean} xml @param {unknown} level */
function comment(p, message, source, xml, level) {
  const fields = p.split(',');
  if (typeof message !== 'string' || !fields[0]?.trim()) return;
  const timeSeconds = Number(fields[0]);
  if (!Number.isFinite(timeSeconds) || timeSeconds < 0) return;
  const modeCode = Number(fields[1]);
  if (![1, 2, 3, 4, 5].includes(modeCode)) return;
  const rgb = fields[xml ? 3 : 2];
  const color = rgb && /^\d+$/.test(rgb) && Number(rgb) <= 0xffffff
    ? '#' + Number(rgb).toString(16).padStart(6, '0') : '#ffffff';
  const author = fields[xml ? 6 : 3] ?? '';
  const tag = /^\[([^\]\r\n]{1,48})\]/.exec(author)?.[1];
  const text = message.replace(/\s*(?:[（(](?:点赞|赞|likes?)\s*[:：]?\s*\d+[)）]|👍\s*\d+)\s*$/iu, '')
    .replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 512);
  if (!text) return;
  /** @type {Comment} */
  const cue = { timeSeconds, text, color, mode: modeCode === 5 ? 'top' : modeCode === 4 ? 'bottom' : 'scroll',
    source: tag || source };
  const rank = level ?? (xml ? fields[8] : undefined);
  if (rank != null && rank !== '' && Number.isSafeInteger(Number(rank)) && Number(rank) >= 0) cue.level = Number(rank);
  return cue;
}

/** @param {string} value */
function decodeEntities(value) {
  return value.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (_, entity) => {
    switch (entity) {
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'lt': return '<';
      case 'gt': return '>';
    }
    const n = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
  });
}

/** Read the XML comment format in a headless worker. Declarations with external or custom entities are unsupported.
 * @param {string} xml @returns {Comment[]} */
function parseXml(xml) {
  if (xml.length > xmlLimit) throw new Error('size');
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/gy;
  const stack = [];
  /** @type {Comment[]} */
  const cues = [];
  let root = false, offset = 0, text = '';
  /** @type {Map<string, string> | undefined} */
  let attributes;
  while (offset < xml.length) {
    const row = token.exec(xml);
    if (!row) throw new Error('xml');
    offset = token.lastIndex;
    const [, cdata, end, start, attrs, empty, characters] = row;
    if (start) {
      if (!stack.length) {
        if (root || start !== 'i') throw new Error('xml');
        root = true;
      }
      if (attributes || stack.length >= 32) throw new Error('xml');
      if (empty) continue;
      if (start === 'd' && stack.length === 1) {
        attributes = new Map();
        for (const attr of (attrs ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          attributes.set(attr[1] ?? '', decodeEntities(attr[2] ?? attr[3] ?? ''));
        }
        text = '';
      }
      stack.push(start);
    } else if (end) {
      if (stack.pop() !== end) throw new Error('xml');
      if (attributes && end === 'd') {
        const cue = comment(attributes.get('p') ?? '', text, attributes.get('source') || 'XML', true, attributes.get('level'));
        if (cue) cues.push(cue);
        if (cues.length > maxComments) throw new Error('size');
        attributes = undefined;
      }
    } else if (attributes && text.length < 1024) {
      text += cdata ?? decodeEntities(characters ?? '');
    } else if (!stack.length && (characters?.trim() || cdata !== undefined)) {
      throw new Error('xml');
    }
  }
  if (!root || stack.length) throw new Error('xml');
  return cues.sort((a, b) => a.timeSeconds - b.timeSeconds);
}

const officialBase = 'https://api.dandanplay.net/api/v2/';

/** @param {Values} values @param {string} base */
function dandanConnection(values, base) {
  const proxy = values.service === 'proxy';
  const appId = String((proxy ? values.proxyAppId : values.appId) ?? '').trim();
  const secret = String((proxy ? values.proxyAppSecret : values.appSecret) ?? '').trim();
  if (!!appId !== !!secret) throw new Error('unauthorized');
  return { base, name: 'DandanPlay', appId, secret };
}

/** @param {Values} values @returns {{base: string, name: string, appId?: string, secret?: string}} */
function connection(values) {
  if (values.service === 'proxy' || values.service === 'misaka') {
    const proxy = values.service === 'proxy';
    const address = String((proxy ? values.corsProxy : values.address) ?? '').trim();
    let url;
    try { url = new URL(address); } catch { throw new Error('address'); }
    if (!/^https?:\/\/[^/]/i.test(address) || /[\\?#\s]/.test(address) || url.username || url.password || url.port === '0'
      || url.hostname.toLowerCase() === 'api.dandanplay.net') throw new Error('address');
    const prefix = url.href.replace(/\/+$/, '');
    if (proxy) {
      // Accept either the proxy prefix or the complete proxied API base.
      const target = 'https://api.dandanplay.net';
      const base = prefix.endsWith('/' + target + '/api/v2') ? prefix + '/'
        : (prefix.endsWith('/' + target) ? prefix : prefix + '/' + target) + '/api/v2/';
      return dandanConnection(values, base);
    }
    const token = String(values.token ?? '').trim();
    if (!token || /[\/\\?#\s]/.test(token) || token === '.' || token === '..') throw new Error('unauthorized');
    // https://docs.misaka10876.top/类dandanplay接口
    return { base: prefix + '/api/v1/' + encodeURIComponent(token) + '/api/v2/', name: 'Misaka' };
  }
  if (values.service !== 'official' && values.service !== undefined) throw new Error('unsupported');
  return dandanConnection(values, officialBase);
}

/** @param {Context} context @param {string} input */
async function digest(context, input) {
  const bytes = new TextEncoder().encode(input);
  if (context.sha256) return context.sha256(bytes);
  if (!globalThis.crypto?.subtle) throw new Error('unsupported');
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** @param {Response} response */
async function readJson(response) {
  if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'response');
  const reader = response.body?.getReader();
  if (!reader || Number(response.headers.get('content-length')) > replyLimit) {
    await reader?.cancel();
    throw new Error(reader ? 'size' : 'response');
  }
  const chunks = [];
  const decoder = new TextDecoder();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > replyLimit) { await reader.cancel(); throw new Error('size'); }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  const data = JSON.parse(chunks.join(''));
  if (!data || data.success === false || data.errorCode) throw new Error('response');
  return data;
}

/** @param {Context} context @param {ReturnType<typeof connection>} service @param {string} path
 * @param {Record<string, unknown>} [body] */
async function request(context, service, path, body) {
  const url = new URL(path, service.base);
  const payload = body ? JSON.stringify(body) : undefined;
  // Direct-mapped, credential-scoped SQLite entries bound disk use without a shared eviction index.
  const identity = path !== 'version' && (context.sha256 || globalThis.crypto?.subtle) ? Array.from(await digest(context, JSON.stringify([
    url.href, service.appId, service.secret, payload,
  ])), b => b.toString(16).padStart(2, '0')).join('') : undefined;
  // Keep the search, match and comment replies for a single title from evicting each other.
  const kind = path.split('/')[0];
  const buckets = kind === 'comment' ? 128 : 64;
  const cacheKey = identity && 'response-' + kind + '-' + (parseInt(identity.slice(0, 2), 16) % buckets);
  const saved = cacheKey && await context.storage.get(cacheKey).catch(() => null);
  let cached;
  if (saved) {
    try { cached = JSON.parse(saved); } catch { /* Discard an unreadable cache entry. */ }
    if (cached?.identity !== identity) cached = undefined;
    if (cached?.expires > Date.now()) return cached.data;
  }
  const headers = new Headers({ Accept: 'application/json' });
  if (payload) headers.set('Content-Type', 'application/json');
  if (service.appId && service.secret) {
    // Signature mode for approved client applications: https://doc.dandanplay.com/open/
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signedPath = new URL(path, officialBase).pathname;
    const sha = await digest(context, service.appId + timestamp + signedPath + service.secret);
    headers.set('X-AppId', service.appId);
    headers.set('X-Timestamp', timestamp);
    headers.set('X-Signature', btoa(String.fromCharCode(...sha)));
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    let response;
    try {
      response = await (context.fetch ?? fetch)(url.href, { method: payload ? 'POST' : 'GET', body: payload, headers,
        signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        // The official comment endpoint can redirect to its comment CDN.
        redirect: service.base === officialBase && path.startsWith('comment/') ? 'follow' : 'error' });
    } catch {
      if (cached) return cached.data;
      throw new Error('request');
    }
    const data = await readJson(response);
    if (cacheKey) {
      const entry = JSON.stringify({ identity, expires: Date.now() + 2 * 60 * 60 * 1000, data });
      if (entry.length <= 2 * 1024 * 1024) await context.storage.set(cacheKey, entry).catch(() => {});
    }
    return data;
  } finally { clearTimeout(timeout); }
}

/** @param {unknown} row @param {unknown} series @returns {Match | undefined} */
function candidate(row, series) {
  const data = /** @type {{ episodeId?: unknown, episodeTitle?: unknown, shift?: unknown } | null} */ (row);
  const id = Number(data?.episodeId);
  if (!Number.isSafeInteger(id) || id < 1 || typeof data?.episodeTitle !== 'string') return;
  const label = [series, data.episodeTitle].filter(part => typeof part === 'string' && part.trim()).join(' · ');
  if (!label) return;
  return { id: String(id), label, shiftSeconds: typeof data.shift === 'number' && Number.isFinite(data.shift) ? data.shift : 0 };
}

/** @type {NonNullable<Plugin['findMatches']>} */
export async function findDanmakuMatches(fp, context, values, method) {
  const service = connection(values);
  if (values.service === 'misaka' && values.verifyServer === true) {
    // Misaka documents the token-scoped version endpoint for validating a configured connection.
    const status = await request(context, service, 'version');
    if (status.success !== true || typeof status.version !== 'string') throw new Error('response');
  }
  const hash = fp.prefixMd5 && /^[a-f\d]{32}$/i.test(fp.prefixMd5) ? fp.prefixMd5.toLowerCase() : null;
  // The official match endpoint rejects an empty fileHash even for fileNameOnly.
  // Server streams without file access can still be searched by title and episode.
  if (method === 'match' && (hash || values.service === 'misaka')) {
    const episode = fp.episodeNumber === undefined ? '' : 'E' + String(fp.episodeNumber).padStart(2, '0');
    const season = fp.seasonNumber === undefined ? '' : 'S' + String(fp.seasonNumber).padStart(2, '0');
    const file = fp.fileName?.trim();
    const name = (file && !/^[a-z][\w+.-]*:\/\//i.test(file) && file.split(/[\\/]/).pop()?.replace(/\.[a-z\d]{1,6}$/i, ''))
      || [fp.title.trim(), season + episode].filter(Boolean).join(' ');
    const data = await request(context, service, 'match', {
      fileName: name, fileHash: hash, fileSize: fp.fileSizeBytes ?? 0,
      videoDuration: Number.isFinite(fp.durationSeconds) ? Math.max(0, Math.round(fp.durationSeconds ?? 0)) : 0,
      matchMode: hash ? 'hashAndFileName' : 'fileNameOnly',
    });
    if (data.matches != null && !Array.isArray(data.matches)) throw new Error('response');
    const matches = (data.matches ?? []).flatMap(/** @param {{ animeTitle?: string }} row */ row => candidate(row, row?.animeTitle) ?? []);
    if (matches.length) {
      const verified = data.isMatched === true && matches.length === 1;
      return { exact: !!hash && verified, ...(!hash && verified && { verifiedMetadata: true }), matches };
    }
  }
  const episodeTag = /^(.*?)\bS(\d{1,2})E(\d{1,3})\b/i.exec(fp.title.replace(/[._]/g, ' '));
  const title = (episodeTag?.[1] || fp.title).trim();
  if (title.length < 2) throw new Error('query');
  const query = new URLSearchParams({ anime: title });
  const episode = fp.episodeNumber ?? Number(episodeTag?.[3]);
  const season = fp.seasonNumber ?? Number(episodeTag?.[2]);
  if (Number.isSafeInteger(episode) && episode > 0) query.set('episode', String(episode));
  const data = await request(context, service, 'search/episodes?' + query);
  if (data.animes != null && !Array.isArray(data.animes)) throw new Error('response');
  /** @type {Match[]} */
  const matches = [];
  let verified = false;
  for (const anime of data.animes ?? []) {
    if (!Array.isArray(anime?.episodes)) continue;
    for (const row of anime.episodes) {
      const match = candidate(row, anime.animeTitle);
      if (!match) continue;
      matches.push(match);
      // The search endpoint can return related series or a whole season for a single episode.
      // A lone fuzzy hit is still a choice, not permission to load another episode.
      if (method !== 'match' || typeof anime.animeTitle !== 'string'
        || anime.animeTitle.trim().normalize('NFKC').toLowerCase() !== title.normalize('NFKC').toLowerCase()) continue;
      const number = /^(?:S(\d+)E|第\s*|(?:ep(?:isode)?\.?|e|#)\s*)?(\d+)(?!\d|\.\d)/i.exec(row.episodeTitle.trim().normalize('NFKC'));
      const sameSeason = number?.[1] ? Number(number[1]) === (season || 1) : !(season > 1);
      verified = sameSeason && (Number.isNaN(episode) ? !number : episode === Number(number?.[2]));
    }
  }
  return { exact: false, ...(verified && matches.length === 1 && { verifiedMetadata: true }), matches };
}

/** @type {Plugin['fetchComments']} */
export async function fetchDanmakuComments(fp, context, values = {}, match) {
  if (fp.sidecarXmlText !== undefined) return parseXml(fp.sidecarXmlText);
  if (!match || !/^[1-9]\d*$/.test(match.id)) throw new Error('match');
  const service = connection(values);
  const data = await request(context, service, 'comment/' + match.id + '?withRelated=true');
  if (!Array.isArray(data.comments)) throw new Error('response');
  if (data.comments.length > maxComments) throw new Error('size');
  /** @type {Comment[]} */
  const cues = [];
  for (const row of data.comments) {
    if (typeof row?.p !== 'string') continue;
    const cue = comment(row.p, row.m, typeof row.source === 'string' ? row.source : service.name, false, row.level);
    if (cue) {
      cue.timeSeconds += match.shiftSeconds ?? 0;
      if (cue.timeSeconds >= 0) cues.push(cue);
    }
  }
  return cues.sort((a, b) => a.timeSeconds - b.timeSeconds);
}
