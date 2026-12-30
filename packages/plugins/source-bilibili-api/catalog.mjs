import { account, api, pair } from './account.mjs';
import { play } from './streams.mjs';

const pageSize = 20;
const idPattern = /^BV[a-zA-Z0-9]{10}$/;
const codecNames = ['auto', 'h264', 'hevc', 'av1'];
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };

function title(text) {
  return String(text ?? '').replace(/<\/?em(?:\s[^>]*)?>/gi, '')
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/gi, (_, name) => entities[name.toLowerCase()]).trim();
}

function directId(input) {
  if (/^https:\/\//i.test(input)) {
    let url;
    try { url = new URL(input); } catch { return; }
    if (!['www.bilibili.com', 'm.bilibili.com'].includes(url.hostname) || url.username || url.password) return;
    input = /^\/video\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  if (idPattern.test(input)) return { bvid: input };
  if (/^av[1-9]\d*$/i.test(input)) return { aid: input.slice(2) };
}

function item(video, last) {
  const name = title(video.title);
  if (!idPattern.test(video.bvid) || !name) throw Error('response');
  const duration = String(video.duration ?? 0).split(':').reduce((seconds, value) => seconds * 60 + Number(value), 0);
  const author = video.owner?.name ?? video.author;
  const pic = String(video.pic ?? '').replace(/^(?:http:)?\/\//, 'https://');
  const posterUrl = /^https:\/\/[a-z0-9.-]+\.hdslb\.com\//i.test(pic) ? pic : undefined;
  const year = video.pubdate > 0 ? new Date(video.pubdate * 1000).getUTCFullYear() : undefined;
  return { id: video.bvid, title: name, year, posterUrl, overview: [author, video.desc ?? video.description].filter(Boolean).join('\n'),
    duration: last?.duration ?? (Number.isFinite(duration) && duration > 0 ? duration : 0), position: last?.position ?? 0 };
}

async function open(values, context, previous, signal = context.signal) {
  const client = await account(context, previous, signal);
  const codec = codecNames.includes(values.codec) ? values.codec : 'auto';
  const historyKey = 'resume:' + (client.userId ?? 'guest');
  const history = new Map(JSON.parse(await context.storage.get(historyKey) ?? '[]'));
  const sessions = new Map();
  let next = 0, closed = false, write = Promise.resolve();
  if (signal?.aborted || context.signal?.aborted) throw Error('closed');
  await context.storage.set('session', JSON.stringify({ codec, cookies: client.cookies }));

  async function view(id, owner) {
    const params = directId(id);
    if (!params) throw Error('unsupported');
    const video = await client.request('/x/web-interface/view', params, false, owner);
    if ((params.bvid && params.bvid !== video.bvid) || (params.aid && params.aid !== String(video.aid))) throw Error('response');
    return video;
  }

  function last(id) {
    for (const entry of Array.from(history.values()).reverse()) if (entry.id === id) return entry;
  }

  async function browseMovies(input = '', offset = 0, resumeOnly = false, owner) {
    if (closed) throw Error('closed');
    const search = input.trim();
    if (resumeOnly) {
      const seen = new Set(), entries = [];
      for (const { part, ...entry } of Array.from(history.values()).reverse()) {
        if (seen.has(entry.id) || !entry.title.toLowerCase().includes(search.toLowerCase())) continue;
        seen.add(entry.id);
        entries.push(entry);
      }
      return { entries: entries.slice(offset, offset + pageSize), next: entries.length > offset + pageSize ? offset + pageSize : null };
    }
    if (directId(search)) {
      if (offset > 0) return { entries: [], next: null };
      const video = await view(search, owner);
      return { entries: [item(video, last(video.bvid))], next: null };
    }
    const page = Math.floor(offset / pageSize) + 1;
    const data = search
      ? await client.request('/x/web-interface/wbi/search/type', { search_type: 'video', keyword: search, page, page_size: pageSize }, true, owner)
      : await client.request('/x/web-interface/popular', { pn: page, ps: pageSize }, false, owner);
    const results = search ? data.result ?? [] : data.list;
    if (!Array.isArray(results)) throw Error('response');
    const entries = results.slice(offset % pageSize).filter(video => idPattern.test(video?.bvid))
      .map(video => item(video, last(video.bvid)));
    const more = search ? page < data.numPages : !data.no_more;
    return { entries, next: more && results.length ? page * pageSize : null };
  }

  async function details(itemId, selected, _spoilers, owner) {
    const video = await view(itemId, owner);
    if (video.rights?.is_stein_gate || !Array.isArray(video.pages) || !video.pages.length) throw Error('unsupported');
    const versions = video.pages.map((page, index) => {
      if (!Number.isSafeInteger(page.cid) || page.cid <= 0 || !(page.duration > 0)) throw Error('response');
      const id = String(page.cid);
      return { id, name: (index + 1) + '. ' + title(page.part || video.title), duration: page.duration, container: 'mp4',
        position: history.get(video.bvid + '/' + id)?.position ?? 0, chapters: [] };
    });
    const desired = selected ?? last(video.bvid)?.part;
    const active = versions.find(version => version.id === desired) ?? (selected ? undefined : versions[0]);
    if (!active) throw Error('unsupported');
    return { ...item(video), type: 'movie', versionId: active.id, versions, chapters: active.chapters,
      duration: active.duration, position: active.position };
  }

  async function prepare(itemId, position, supported, useDecoder, options = {}) {
    const detail = await details(itemId, options.mediaSourceId);
    const id = 'dash-' + (++next);
    const delivery = await play(client.request, id, detail.id, detail.versionId, codec, options);
    if (closed) throw Error('closed');
    sessions.set(id, { ...delivery, detail, options: { ...options, qualityId: delivery.stream.selectedQualityId } });
    return delivery.stream;
  }

  async function update(id, event, position) {
    const playing = sessions.get(id);
    if (!playing || closed) return;
    if (event === 'stop') sessions.delete(id);
    if (!Number.isFinite(position) || position < 0) return;
    const { id: itemId, versionId: part, title, year, posterUrl, duration, overview } = playing.detail;
    const key = itemId + '/' + part;
    history.delete(key);
    if (position > 0 && position < duration * 0.95) {
      history.set(key, { id: itemId, part, title, year, posterUrl, overview: overview.slice(0, 512), duration, position });
      if (history.size > 200) history.delete(history.keys().next().value);
    }
    const snapshot = JSON.stringify(Array.from(history));
    write = write.catch(() => {}).then(() => context.storage.set(historyKey, snapshot));
    await write;
  }

  function dispose() {
    closed = true;
    client.close();
    sessions.clear();
    history.clear();
    return write;
  }

  const revision = 'bilibili-' + (client.userId ?? 'guest');
  const sections = [['resume', 'resume-video'], ['popular', 'latest']].map(([id, kind]) =>
    ({ id, kind, originId: id, viewType: 'landscape-cards', imagePreference: 'thumb', direction: 'horizontal' }));
  async function cards(token, text, offset, resume, limit = pageSize, owner) {
    if (closed || token !== revision) throw Error('configuration-changed');
    const page = await browseMovies(text, offset, resume, owner);
    if (closed) throw Error('closed');
    const entries = page.entries.slice(0, limit).map(entry => ({ ...entry, kind: 'video', playable: true, thumbUrl: entry.posterUrl }));
    return { entries, next: entries.length < page.entries.length ? offset + entries.length : page.next };
  }
  return {
    serverId: 'bilibili', serverName: 'Bilibili', address: api, playable: true,
    userId: client.userId, username: client.username, accountKind: client.userId ? 'user' : 'anonymous',
    browseMovies: (input, offset, resumeOnly, _locale, _order, signal) => browseMovies(input, offset, resumeOnly, signal),
    details, prepare, update, dispose,
    async presentation() {
      if (closed) throw Error('closed');
      return { revision, administrator: false, home: { sections, format: 'fixed', allDisabled: false },
        library: { views: [], spoilerPolicy: 'none', inlineSpecials: false, autoJumpSingleFolder: false,
          seriesDisplay: 'seasons', hideMissingEpisodes: false },
        settings: { skipBackSeconds: 10, skipForwardSeconds: 30, autoplayNext: false, hidePlayedInLatest: false },
        search: { groups: ['videos'], empty: 'none', shortTermHint: false } };
    },
    async homeEditor() {
      if (closed) throw Error('closed');
      return { revision, blocks: sections.map(({ id, kind }) => ({ id, value: kind })), choices: [], views: [], readOnly: true, resetsWhenEmpty: false };
    },
    fetchPage(token, section, offset) {
      if (!sections.some(row => row.id === section)) throw Error('unsupported');
      return cards(token, '', offset, section === 'resume');
    },
    async searchCatalog(token, query, owner) {
      if (owner?.aborted) throw Error('aborted');
      if (!query.text.trim() || query.group && query.group !== 'videos' || query.excludeGroups?.includes('videos'))
        return { entries: [], next: null };
      return cards(token, query.text, query.offset, false, query.limit, owner);
    },
    async catalogDetails(domain, id) {
      if (domain !== 'movie') throw Error('unsupported');
      const video = await view(id);
      return item(video, last(video.bvid));
    },
    selectQuality(qualityId, positionMs, request) {
      return prepare(request.itemId, positionMs / 1000, request.supported, request.useDecoder, { ...request.options, qualityId });
    },
    async refreshStream(id) {
      const state = sessions.get(id);
      if (!state?.stream.expiresAtMs || state.stream.expiresAtMs <= Date.now()) throw Error('request');
      const next = await play(client.request, id, state.detail.id, state.detail.versionId, codec, state.options, state);
      if (sessions.get(id) !== state) throw Error('closed');
      sessions.set(id, { ...state, ...next });
      return next.stream;
    },
    async signOut() {
      try { await dispose(); }
      finally { await Promise.all(['session', historyKey].map(key => context.storage.delete(key))); }
    },
  };
}

export function connectSource(values, context) {
  return open(values, context);
}

export async function restoreSource(context) {
  const saved = JSON.parse(await context.storage.get('session') ?? 'null');
  if (!saved?.cookies?.buvid3 || !codecNames.includes(saved.codec)) throw Error('unauthorized');
  return open({ codec: saved.codec }, context, saved.cookies);
}

export function beginDeviceSignIn(values, context) {
  return pair(values, context, open);
}
