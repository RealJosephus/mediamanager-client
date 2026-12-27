import { scopedMediaLink } from '../../plugin-sdk/src/media-links.ts';
import { delivery, digest, formats } from './formats.mjs';

const pageSize = 32, keep = 200;
const sections = [['resume', 'resume-video'], ['pages', 'latest']].map(([id, kind]) =>
  ({ id, kind, originId: id, viewType: 'landscape-cards', imagePreference: 'thumb', direction: 'horizontal' }));
const clean = value => typeof value === 'string' ? value.replace(/https?:\/\/\S+/gi, '').trim() : '';

function metadata(source, page, id) {
  const title = clean(source.title).slice(0, 512) || page.hostname;
  const overview = [clean(source.uploader ?? source.channel), clean(source.description)].filter(Boolean).join('\n').slice(0, 2048);
  const duration = Number.isFinite(source.duration) && source.duration > 0 ? source.duration : 0;
  const date = /^(\d{4})(\d\d)(\d\d)$/.exec(source.release_date ?? source.upload_date ?? '');
  const year = date ? Number(date[1]) : Number(source.release_year);
  const chapters = [];
  if (Array.isArray(source.chapters)) {
    for (const chapter of source.chapters) {
      const start = chapter?.start_time, name = clean(chapter?.title);
      if (Number.isFinite(start) && start >= 0 && (!duration || start < duration) && name && chapters.length < 2048)
        chapters.push({ start, title: name.slice(0, 256) });
    }
    chapters.sort((a, b) => a.start - b.start);
  }
  let posterUrl;
  try {
    const url = new URL(source.thumbnail);
    if (url.protocol === 'https:' && !url.search && !url.hash && !url.username && !url.password && url.href.length <= 2048)
      posterUrl = url.href;
  } catch { /* Artwork is optional. */ }
  return { entry: { id, title, overview, duration, posterUrl, year: Number.isInteger(year) && year > 0 && year < 10000 ? year : undefined,
    premiereDate: date ? date[1] + '-' + date[2] + '-' + date[3] : undefined }, chapters };
}

async function open(context, values) {
  if (typeof context.extractMedia !== 'function') throw Error('unsupported');
  const root = context.address ?? values?.address?.trim();
  if (!scopedMediaLink(root, root) || /[?#]/.test(root)) throw Error('address');
  const address = new URL(root).href.replace(/\/+$/, '') + '/';
  const serverId = await digest(context, ['site', address]);
  const revision = 'pages-' + serverId;
  const { storage } = context;
  let closed = false, serial = 0, writes = Promise.resolve(), work = Promise.resolve();
  const sessions = new Map(), pending = new Map(), cached = new Map();
  const saved = JSON.parse(await storage.get('catalog') ?? 'null');
  if (saved && saved.address !== address || !values && !saved) throw Error('unauthorized');
  let pages = new Map();
  for (const row of saved?.pages ?? []) {
    if (!/^[0-9a-f]{64}$/.test(row?.entry?.id) || scopedMediaLink(address, row.page) !== row.page) throw Error('unauthorized');
    pages.set(row.entry.id, row);
  }
  function active() {
    if (closed || context.signal?.aborted) throw Error('closed');
  }
  function persist(change) {
    active();
    const operation = writes.then(async () => {
      active();
      const next = new Map(pages);
      change(next);
      if (next.size > keep) {
        const playing = new Set(Array.from(sessions.values(), state => state.itemId));
        for (const id of next.keys()) {
          if (next.size <= keep) break;
          if (!playing.has(id)) next.delete(id);
        }
      }
      await storage.set('catalog', JSON.stringify({ address, pages: Array.from(next.values()) }));
      active();
      pages = next;
    });
    writes = operation.catch(() => {});
    return operation;
  }
  function item(id, version) {
    active();
    const value = pages.get(id);
    if (!value || version !== undefined && version !== id) throw Error('configuration-changed');
    return value;
  }
  async function extract(page) {
    active();
    const source = await context.extractMedia(page);
    active();
    const mediaId = source?.id;
    if (typeof mediaId !== 'string' || !mediaId.trim()) throw Error('response');
    const id = await digest(context, [serverId, page, source.extractor_key ?? source.extractor, mediaId]);
    const url = new URL(page);
    const files = await formats(context, source, url);
    // This verifies that at least one full, unprotected playback path exists.
    delivery(files, 'check', id, {});
    if (url.search && [...files.video, ...files.audio, ...files.captions, files.manifest].some(file => file?.url === page))
      throw Error('address');
    const links = [...files.video, ...files.audio, ...files.captions, files.manifest];
    const until = Math.min(Date.now() + 30000, ...links.filter(row => row?.expires).map(row => row.expires - 15000));
    const result = { ...metadata(source, url, id), files, until };
    active();
    cached.delete(page);
    cached.set(page, result);
    if (cached.size > 4) cached.delete(cached.keys().next().value);
    return result;
  }
  function load(page, fresh = false) {
    active();
    const known = cached.get(page);
    if (!fresh && known && known.until > Date.now()) return Promise.resolve(known);
    if (pending.has(page)) return pending.get(page);
    // The host grants one process at a time to an instance. A concurrent
    // details request for the same page joins the operation already running.
    const operation = work.then(() => extract(page)).finally(() => pending.delete(page));
    pending.set(page, operation);
    work = operation.then(() => {}, () => {});
    return operation;
  }
  async function resolveMediaLink(input) {
    const page = scopedMediaLink(address, input);
    if (!page) throw Error('address');
    const { entry } = await load(page);
    await persist(next => {
      const last = next.get(entry.id)?.entry;
      next.delete(entry.id);
      next.set(entry.id, { page, entry: { ...entry, duration: entry.duration || last?.duration || 0,
        position: last?.position ?? 0, played: last?.played ?? false } });
    });
    return { ...item(entry.id).entry };
  }
  async function current(id, version, fresh) {
    const page = item(id, version).page;
    const value = await load(page, fresh);
    if (value.entry.id !== id || item(id, version).page !== page) throw Error('configuration-changed');
    return value;
  }
  function browse(search = '', offset = 0, resumeOnly = false, limit = pageSize) {
    active();
    const text = search.trim().toLowerCase();
    const entries = Array.from(pages.values(), row => row.entry).reverse()
      .filter(entry => (!resumeOnly || entry.position > 0 && !entry.played) && entry.title.toLowerCase().includes(text));
    return { entries: entries.slice(offset, offset + limit).map(entry => ({ ...entry })),
      next: offset + limit < entries.length ? offset + limit : null };
  }
  function cards(token, search, offset, resume, limit) {
    if (token !== revision) throw Error('configuration-changed');
    const page = browse(search, offset, resume, limit);
    return { ...page, entries: page.entries.map(entry => ({ ...entry, kind: 'video', playable: true, thumbUrl: entry.posterUrl })) };
  }
  async function details(id, version) {
    const { entry, chapters } = await current(id, version);
    const last = item(id).entry;
    const duration = entry.duration || last.duration;
    const position = last.position;
    return { ...entry, type: 'movie', versionId: id, chapters, duration, position, positionKnown: true, played: last.played,
      versions: [{ id, name: entry.title, duration, position, positionKnown: true, chapters }] };
  }
  async function prepare(itemId, position, supported, useDecoder, options = {}) {
    const { files } = await current(itemId, options.mediaSourceId);
    const id = 'play-' + (++serial);
    const result = delivery(files, id, itemId, options);
    sessions.set(id, { ...result, itemId, options: { ...options, qualityId: result.stream.selectedQualityId } });
    return result.stream;
  }
  async function refreshStream(id) {
    const state = sessions.get(id);
    if (!(state?.stream.expiresAtMs > Date.now())) throw Error('request');
    const { files } = await current(state.itemId, state.itemId, true);
    if (sessions.get(id) !== state) throw Error('closed');
    const result = delivery(files, id, state.itemId, state.options, state);
    sessions.set(id, { ...state, ...result });
    return result.stream;
  }
  function progress(id, update) {
    return persist(next => {
      const row = next.get(id);
      if (!row) throw Error('configuration-changed');
      next.delete(id);
      next.set(id, { ...row, entry: { ...row.entry, ...update(row.entry) } });
    });
  }
  async function update(id, event, position, paused, tracks, ended, duration) {
    const state = sessions.get(id);
    if (!state || closed) return;
    if (event === 'stop') sessions.delete(id);
    if (event === 'start') { state.started = true; return; }
    if (!state.started || !Number.isFinite(position) || position < 0) return;
    const completed = event === 'stop' && ended === true;
    const measured = Number.isFinite(duration) && duration > 0 ? duration : 0;
    await progress(state.itemId, last => ({ position: completed ? 0 : position, played: completed,
      duration: measured || (completed && position) || last.duration }));
  }
  async function dispose() {
    closed = true;
    sessions.clear();
    cached.clear();
    pages.clear();
    await writes;
  }
  if (values) await resolveMediaLink(values.page?.trim());
  active();
  return {
    serverId, serverName: new URL(address).host, address, playable: true, accountKind: 'anonymous',
    resolveMediaLink, details, prepare, refreshStream, update, dispose,
    async browseMovies(search, offset, resume) { return browse(search, offset, resume); },
    async catalogDetails(domain, id) {
      if (domain !== 'movie') throw Error('unsupported');
      return { ...item(id).entry };
    },
    setPlayed(id, played) { return progress(id, () => ({ played, position: 0 })); },
    async presentation() {
      active();
      return { revision, administrator: false, home: { sections, format: 'fixed', allDisabled: false },
        library: { views: [], spoilerPolicy: 'none', inlineSpecials: false, autoJumpSingleFolder: false,
          seriesDisplay: 'seasons', hideMissingEpisodes: false },
        settings: { skipBackSeconds: 10, skipForwardSeconds: 30, autoplayNext: false, hidePlayedInLatest: false },
        search: { groups: ['videos'], empty: 'none', shortTermHint: false } };
    },
    async homeEditor(token) {
      active();
      if (token !== revision) throw Error('configuration-changed');
      return { revision, blocks: sections.map(({ id, kind }) => ({ id, value: kind })), choices: [], views: [], readOnly: true, resetsWhenEmpty: false };
    },
    async fetchPage(token, section, offset) {
      if (!sections.some(row => row.id === section)) throw Error('unsupported');
      return cards(token, '', offset, section === 'resume');
    },
    async searchCatalog(token, query, signal) {
      if (signal?.aborted) throw Error('aborted');
      if (!query.text.trim() || query.group && query.group !== 'videos' || query.excludeGroups?.includes('videos'))
        return { entries: [], next: null };
      return cards(token, query.text, query.offset, false, query.limit);
    },
    selectQuality(qualityId, positionMs, request) {
      return prepare(request.itemId, positionMs / 1000, request.supported, request.useDecoder, { ...request.options, qualityId });
    },
    async signOut() { await dispose(); await storage.delete('catalog'); },
  };
}

export function connectSource(values, context) {
  return open(context, values);
}

export function restoreSource(context) {
  return open(context);
}
