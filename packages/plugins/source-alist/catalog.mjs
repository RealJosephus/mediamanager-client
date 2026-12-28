import { account, digest } from './account.mjs';

const original = { id: 'original', label: 'Original', original: true, tierHint: 'original', deliveryKind: 'original' };
const extension = file => file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
const stem = file => file.name.slice(0, file.name.lastIndexOf('.'));
const parent = file => file.path.slice(0, file.path.lastIndexOf('/')) || '/';
const stamp = file => JSON.stringify([file.path, file.kind, file.size, file.modifiedAt, file.revision]);

function checked(rows, file) {
  const row = rows?.get(file.path);
  if (!row || row.entry.kind !== 'file' || row.entry.name !== file.name || stamp(row.entry) !== stamp(file))
    throw Error('configuration-changed');
  return row;
}

function sectionNames(text) {
  const sections = [];
  let section;
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const header = /^id:\s*([^,\s]+)\s*,\s*index:\s*(\d+)\b/i.exec(line);
    if (header) {
      const index = Number(header[2]);
      if (index >= 32 || seen.has(index)) throw Error('response');
      seen.add(index);
      section = { language: header[1] === '--' ? undefined : header[1] };
    } else if (section && /^alt:/i.test(line)) section.title = line.slice(4, 2052).trim();
    else if (section && /^timestamp:/i.test(line)) { sections.push(section); section = undefined; }
  }
  return sections;
}

async function captions(client, rows, selection, signal) {
  const tracks = [];
  for (const { file, data } of selection.subtitles) {
    const ext = extension(file);
    const format = ext === 'smi' ? 'sami' : ext === 'dfxp' ? 'ttml' : ext;
    const suffix = stem(file).slice(stem(selection.file).length).split('.').filter(Boolean);
    const language = suffix.find(word => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(word) && !/^(?:sdh|cc|dvd)$/i.test(word));
    const base = { file, data, format, language, isForced: suffix.some(word => /^forced$/i.test(word)),
      isDefault: suffix.some(word => /^default$/i.test(word)) };
    if (!data) { tracks.push({ ...base, title: file.name }); continue; }
    // The IDX lists languages. Do not fetch any of the bitmap payload until
    // a viewer selects a track. A damaged index cannot block the main file.
    let sections = [];
    try {
      if (!(file.size > 16 * 1024 * 1024)) {
        const { url } = client.authorize(checked(rows, file));
        sections = sectionNames(await client.read(url, signal));
      }
    } catch (error) { if (signal?.aborted) throw error; }
    if (!sections.length) sections.push({});
    sections.forEach((section, track) => {
      const label = section.title || (sections.length > 1 ? String(track + 1) : '');
      tracks.push({ ...base, track, title: label ? file.name + ' · ' + label : file.name,
        language: section.language ?? language });
    });
  }
  return tracks.map((track, i) => ({ ...track, index: 0x40000000 + i }));
}

function companions(selection) {
  return [selection.file, ...selection.audio, ...selection.subtitles.flatMap(({ file, data }) => data ? [file, data] : [file]),
    ...selection.artwork, ...selection.comments];
}

function mediaType(extension, supported) {
  const mime = ['mp4', 'm4v', 'mov'].includes(extension) ? 'video/mp4' : extension === 'webm' ? 'video/webm' : undefined;
  return mime && supported.some(type => type.split(';')[0] === mime) ? mime : undefined;
}

async function open(context, values) {
  const client = await account(context, values);
  const items = new Map(), sessions = new Map();
  let listing, serial = 0, closed = false, writes = Promise.resolve();
  function active(signal) {
    if (closed || signal?.aborted) throw Error('closed');
  }
  function item(id, version) {
    active();
    const bound = items.get(id);
    if (!bound || version !== undefined && version !== bound.version) throw Error('configuration-changed');
    return bound;
  }
  async function listDirectory(path, signal) {
    active(signal);
    const rows = await client.list(path, signal);
    active(signal);
    listing = rows;
    return Array.from(rows.values(), row => row.entry);
  }
  async function selectVfsVideo(selection, signal) {
    active(signal);
    const rows = listing;
    for (const entry of companions(selection)) checked(rows, entry);
    const file = selection.file;
    const id = await digest(context, JSON.stringify([client.scope, file.path]));
    const version = await digest(context, JSON.stringify([id, stamp(file)]));
    const tracks = await captions(client, rows, selection, signal);
    const cover = selection.artwork.find(entry => stem(entry).toLowerCase() === stem(file).toLowerCase()) ?? selection.artwork[0];
    const posterUrl = cover && client.authorize(checked(rows, cover)).url;
    active(signal);
    if (rows !== listing) throw Error('configuration-changed');
    items.delete(id);
    items.set(id, { id, version, selection, tracks, posterUrl });
    // Active occurrences hold their original binding even if browsing continues.
    if (items.size > 128) items.delete(items.keys().next().value);
    return id;
  }
  async function recheck(bound, signal) {
    active(signal);
    const rows = await client.list(parent(bound.selection.file), signal);
    active(signal);
    for (const entry of companions(bound.selection)) checked(rows, entry);
    return rows;
  }
  async function saved(bound) {
    const value = JSON.parse(await context.storage.get('watch.' + bound.version) ?? '{}');
    return { position: Number.isFinite(value?.position) && value.position > 0 ? value.position : 0,
      duration: Number.isFinite(value?.duration) && value.duration > 0 ? value.duration : 0, played: value?.played === true };
  }
  function write(bound, change) {
    const pending = writes.then(async () => {
      const next = change(await saved(bound));
      await context.storage.set('watch.' + bound.version, JSON.stringify(next));
    });
    writes = pending.catch(() => {});
    return pending;
  }
  async function details(id, requested) {
    const bound = item(id, requested);
    const { selection, version, tracks, posterUrl } = bound;
    const { file } = selection;
    await writes;
    const state = await saved(bound);
    if (bound !== item(id, version)) throw Error('configuration-changed');
    const edition = { id: version, name: file.name, container: extension(file), chapters: [],
      position: state.position, positionKnown: true, duration: state.duration,
      tracks: tracks.map(({ index, format, language, title, isForced, isDefault }) => ({ index, kind: 'subtitle',
        external: true, title, language, codec: format === 'idx' ? 'dvdsub' : format, forced: isForced, default: isDefault })) };
    return { id, title: stem(file) || file.name, type: 'movie', overview: '', ...state, positionKnown: true, posterUrl,
      spatialVideo: { fileName: file.name }, versionId: version, versions: [edition], chapters: [],
      danmakuSidecars: selection.comments.map(({ name }, i) => ({ id: id + '.' + version + '.' + i, name })) };
  }
  async function authorize(id, bound, settings) {
    const rows = await recheck(bound);
    let expiresAtMs;
    function link(file) {
      const ticket = client.authorize(checked(rows, file));
      if (ticket.expiresAtMs) expiresAtMs = Math.min(expiresAtMs ?? Infinity, ticket.expiresAtMs);
      return ticket.url;
    }
    const { selection, tracks, version } = bound;
    const { file } = selection;
    const url = link(file);
    const audioFiles = settings.audio ? selection.audio.map(file => ({ url: link(file), title: file.name, format: extension(file) })) : [];
    const externalSubtitles = tracks.map(({ file, data, track, ...summary }) => ({
      ...summary, url: link(file), ...data && { vobSub: { url: link(data), track } },
    }));
    return { id, url, mediaSourceId: version, extension: extension(file), contentType: settings.contentType,
      spatialVideo: { fileName: file.name }, hasAudio: false, decoderTracks: { audioFiles },
      audioIndices: [], audioTracks: [], subtitleIndices: externalSubtitles.map(entry => entry.index), externalSubtitles,
      playMethod: 'DirectPlay', isHls: false, qualities: [original], selectedQualityId: original.id,
      recovery: { alternatives: [] }, expiresAtMs };
  }
  async function prepare(itemId, position, supported, useDecoder, options = {}) {
    const bound = item(itemId, options.mediaSourceId);
    if (options.qualityId !== undefined && options.qualityId !== original.id || options.recoveryId !== undefined) throw Error('unsupported');
    const settings = { audio: !!options.supportsExternalAudio,
      contentType: useDecoder ? undefined : mediaType(extension(bound.selection.file), supported) };
    if (!useDecoder && !settings.contentType) throw Error('unsupported');
    const id = 'video-' + (++serial);
    const stream = await authorize(id, bound, settings);
    if (item(itemId, bound.version) !== bound) throw Error('configuration-changed');
    sessions.set(id, { bound, settings, expires: stream.expiresAtMs });
    return stream;
  }
  async function refreshStream(id) {
    const current = sessions.get(id);
    if (!(current?.expires > Date.now())) throw Error('request');
    const stream = await authorize(id, current.bound, current.settings);
    if (sessions.get(id) !== current || !(stream.expiresAtMs > current.expires)) throw Error('request');
    sessions.set(id, { ...current, expires: stream.expiresAtMs });
    return stream;
  }
  function update(id, event, position, paused, tracks, ended, duration) {
    const session = sessions.get(id);
    if (!session || closed) return;
    if (event === 'stop') sessions.delete(id);
    if (event === 'start') { session.started = true; return; }
    if (!session.started || !Number.isFinite(position) || position < 0) return;
    const measured = Number.isFinite(duration) && duration > 0 ? duration : 0;
    return write(session.bound, last => event === 'stop' && ended
      ? { position: 0, duration: measured || position || last.duration, played: true }
      : { ...last, position, duration: measured || last.duration });
  }
  async function readDanmakuSidecar(reference, signal) {
    const [id, version, index] = reference.split('.');
    const bound = item(id, version);
    const file = bound.selection.comments[Number(index)];
    if (!file || reference !== id + '.' + bound.version + '.' + Number(index)) throw Error('forbidden');
    const rows = await recheck(bound, signal);
    if (file.size > 16 * 1024 * 1024) throw Error('size');
    const xml = await client.read(client.authorize(checked(rows, file)).url, signal);
    active(signal);
    return xml;
  }
  async function dispose() {
    closed = true;
    listing = undefined;
    sessions.clear();
    items.clear();
    await writes;
  }
  const { serverId, serverName, username, userId, address } = client;
  return { serverId, serverName, username, userId, address, playable: true, accountKind: 'user',
    listDirectory, selectVfsVideo, details, prepare, refreshStream, readDanmakuSidecar, update, dispose,
    setPlayed(id, played) { return write(item(id), last => ({ ...last, position: 0, played })); },
    async signOut() {
      await dispose();
      try { await client.logout(); }
      finally {
        const keys = await context.storage.listKeys();
        await Promise.all(keys.filter(key => key === 'session' || key.startsWith('watch.')).map(key => context.storage.delete(key)));
      }
    },
  };
}

export function connectSource(values, context) {
  return open(context, values);
}

export function restoreSource(context) {
  return open(context);
}
