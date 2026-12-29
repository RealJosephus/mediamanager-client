// @ts-check

import { openMetadataSnapshot } from './metadata-review.mjs';
import { fileAttachment } from '../plugin-sdk/src/file-data.ts';
import { action } from './media-browser-controls.mjs';
import { subtitlePage, subtitlePrefix as prefix, validMetadataId } from './metadata-page.mjs';
import { records } from './metadata-values.mjs';
import { key, record, validId } from './presentation-cards.mjs';
import { subtitleSearch } from './subtitle-search.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').AdminSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {Record<string, any>} Row */
/** @typedef {import('./subtitle-search.mjs').Search} Search */

const formats = ['ass', 'mks', 'sami', 'smi', 'srt', 'ssa', 'sub', 'sup', 'vtt'];

/** Preserve regional codes. Deduplicate aliases without replacing server-supplied names.
 * @param {unknown} cultures */
function languages(cultures) {
  /** @type {Map<string, import('../plugin-sdk/src/index.ts').UiSchemaOption>} */
  const unique = new Map();
  for (const row of records(cultures)) {
    const short = row.TwoLetterISOLanguageName;
    const iso = row.ThreeLetterISOLanguageName ?? row.ThreeLetterISOLanguageNames?.[0];
    const value = typeof short === 'string' && short.includes('-') ? short : iso || short;
    if (typeof value !== 'string' || !/^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(value) || unique.has(value)) continue;
    const name = row.DisplayName || row.Name;
    unique.set(value, { value, label: typeof name === 'string' && name.trim() ? name + ' (' + value + ')' : value });
  }
  if (!unique.size) throw new Error('response');
  return [...unique.values()];
}

/** @param {Translate} tr @param {Row} track */
function trackTitle(tr, track) {
  return [tr.number(track.Index), track.DisplayTitle || track.Title, track.Language, track.Codec,
    track.IsForced && tr('Forced subtitles'), track.IsHearingImpaired && tr('Hearing impaired')].filter(Boolean).join(' · ');
}

/** @param {Translate} tr @param {Request} request @param {() => Promise<{user: string, download: boolean, remove: boolean}>} authorize
 * @param {boolean} linked @param {Review} [reviewConfiguration] @param {boolean} [limited] */
export function subtitleEditor(tr, request, authorize, linked, reviewConfiguration, limited = false) {
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @type {{page: string, version: string, search: Search} | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(prefix);
  /** @param {Row} item */
  const links = item => {
    const value = subtitlePage(item);
    return value ? [{ value, label: tr('Manage subtitles') }] : [];
  };

  /** @param {string} id */
  async function inspect(id) {
    const { user, download, remove } = await authorize();
    const target = 'Items/' + id, path = target + '/MetadataEditor';
    // The metadata editor and subtitle removal require elevation. A subtitle
    // manager can read the public language list and their own visible item.
    const review = limited ? undefined : await reviewConfiguration?.(path);
    const info = limited ? undefined : record(review ? review.document : await (await request(path)).json());
    const item = record(await (await request('Users/' + user + '/' + target)).json());
    if (key(item.Id) !== key(id) || !subtitlePage(item)) throw new Error('configuration-changed');
    // Bind edits to the actual edition. Never use the first stream list of an
    // unrelated edition when a different version was opened from the card.
    const sources = records(item.MediaSources);
    const matches = sources.filter(source => key(source.ItemId ?? source.Id) === key(id));
    const source = matches.length === 1 ? matches[0]
      : linked && !matches.length && sources.length === 1 && !sources[0]?.ItemId ? sources[0] : undefined;
    if (sources.length && !source) throw new Error('configuration-changed');
    // Linked sources can have an opaque identifier such as mediasource_15.
    // Only the backing ItemId identifies the editable library record.
    const sourceId = source ? source.Id : id;
    if (linked ? !validId(sourceId) || /\x7f/.test(sourceId) : !validMetadataId(sourceId)) throw new Error('response');
    const tracks = records(source?.MediaStreams ?? item.MediaStreams).filter(track => track.Type === 'Subtitle');
    const indexes = new Set();
    for (const track of tracks) {
      if (!Number.isSafeInteger(track.Index) || track.Index < 0 || indexes.has(track.Index)) throw new Error('response');
      indexes.add(track.Index);
    }
    const choices = download ? languages(info?.Cultures?.length ? info.Cultures : await (await request('Localization/Cultures')).json()) : [];
    if (review) await (await review.write(path, { method: 'GET' })).arrayBuffer();
    const version = JSON.stringify([item.Name, item.Type, item.Path, sourceId, source?.Path, review?.revisionTag,
      tracks.map(row => [row.Index, row.Path, row.Codec, row.Title, row.DisplayTitle, row.Language,
        row.IsExternal, row.IsForced, row.IsHearingImpaired, row.IsExternalUrl])]);
    return { title: String(item.Name ?? id), type: item.Type, target, version, choices, sourceId, tracks, review, download, remove };
  }

  /** @param {string} page */
  async function open(page) {
    const id = page.slice(prefix.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const pending = next?.page === page ? next : undefined;
    next = undefined;
    const { title, type, target, version, choices, sourceId, tracks, download, remove } = await openMetadataSnapshot(pending, () => inspect(id));
    if (pending && (pending.version !== version || !download)) throw new Error('configuration-changed');
    const search = pending?.search;
    /** @type {Section[]} */
    const sections = [];
    /** @type {Record<string, string | boolean>} */
    const values = {};
    /** @type {Map<string, string>} */
    const removals = new Map();
    const local = 'Videos/' + id + '/Subtitles';
    /** @type {Field[]} */
    const fields = [];
    // Both deletion APIs operate on the underlying file. A container or
    // DVD index can back several independently selectable languages.
    /** @type {Map<string | number, Row[]>} */
    const files = new Map();
    for (const track of tracks) {
      if (!remove || track.IsExternal !== true || track.IsExternalUrl || /^[a-z][\w+.-]*:\/\//i.test(track.Path ?? '')) continue;
      const file = track.Path || track.Index;
      const group = files.get(file) ?? [];
      group.push(track);
      files.set(file, group);
    }
    for (const track of tracks) {
      const label = trackTitle(tr, track), external = track.IsExternal === true;
      fields.push({ kind: 'status-card', id: 'track' + track.Index, label, description: external ? tr('External file') : tr('Embedded track') });
      const group = files.get(track.Path || track.Index);
      if (group && group.at(-1) === track) {
        const name = 'removeTrack' + track.Index;
        fields.push(group.length > 1
          ? action(name, tr('Remove subtitle file ({count} tracks)', { count: tr.number(group.length) }),
            tr('Delete the shared subtitle file for {title}? All of these tracks will be removed.\n{tracks}',
              { title, tracks: group.map(row => trackTitle(tr, row)).join('\n') }))
          : action(name, tr('Remove subtitle {index}', { index: tr.number(track.Index) }),
            tr('Delete {track} from {title}? This removes the file from the server.', { track: label, title })));
        removals.set(name, local + '/' + track.Index + (linked ? '/Delete?MediaSourceId=' + encodeURIComponent(sourceId) : ''));
      }
    }
    if (!fields.length) fields.push({ kind: 'status-card', id: 'emptyTracks', label: tr('Subtitles'), description: tr('No subtitles found.') });
    sections.push({ id: 'tracks', title, fields });
    if (!linked) {
      const option = choices.find(entry => entry.value === 'eng') ?? choices[0];
      if (!option) throw new Error('response');
      values.subtitleLanguage = option.value;
      values.forced = values.hearingImpaired = false;
      sections.push({ id: 'subtitleFile', title: tr('Upload subtitles'), fields: [
        { id: 'subtitleLanguage', kind: 'select', label: tr('Subtitle language'), options: choices, required: true },
        { id: 'forced', kind: 'switch', label: tr('Forced subtitles') },
        { id: 'hearingImpaired', kind: 'switch', label: tr('Hearing impaired') },
        { ...action('uploadSubtitle', tr('Choose subtitle file'), tr('Upload subtitles for {title}?', { title })),
          attachment: 'file', extensions: formats },
      ] });
    }
    const online = download && (type === 'Movie' || type === 'Episode') ? await subtitleSearch(tr, request, target, title, choices,
      linked ? sourceId : undefined, search) : undefined;
    if (online) {
      sections.push(online.section);
      Object.assign(values, online.values);
    }
    return { id, page, local, version, choices, removals, online, values, sections, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    const actionDraftKeys = Object.fromEntries(Object.keys(view.values).map(key => [key, page + ':' + key]));
    return { schema: { version: 1, sections: view.sections }, values: view.values, actionDraftKeys, baselineSnapshot };
  }

  /** @param {string} actionId @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(actionId, values, baseline) {
    const view = revisions.get(baseline);
    if (!view || view.page !== baseline.page || view.used) throw new Error('configuration-changed');
    let route = view.removals.get(actionId);
    const permission = route ? 'remove' : 'download';
    if (!(await authorize())[permission]) throw new Error('forbidden');
    /** @type {import('../plugin-sdk/src/index.ts').SourceRequestInit} */
    const init = { method: 'POST', timeoutMs: 120000 };
    let message;
    if (route) {
      if (Object.keys(values).length) throw new Error('invalid-setting');
      if (!linked) init.method = 'DELETE';
      message = tr('Subtitle removed.');
    } else if (actionId === 'uploadSubtitle' && !linked) {
      const file = fileAttachment(values.uploadSubtitle, formats);
      if (!file || Object.keys(values).length !== 4 || !view.choices.some(option => option.value === values.subtitleLanguage)
        || typeof values.forced !== 'boolean' || typeof values.hearingImpaired !== 'boolean') throw new Error('invalid-setting');
      route = view.local;
      init.body = JSON.stringify({ Language: values.subtitleLanguage, Format: file.extension, Data: file.base64,
        IsForced: values.forced, IsHearingImpaired: values.hearingImpaired });
      message = tr('Subtitle uploaded. Reload after the library refresh.');
    } else {
      if (!view.online) throw new Error('forbidden');
      const command = await view.online.command(actionId, values);
      if (command.search) {
        if (view.used) throw new Error('configuration-changed');
        next = { page: view.page, version: view.version, search: command.search };
        view.used = true;
        return { outcome: 'completed', message: tr('Subtitle search updated.') };
      }
      route = await view.online.verify(command.candidate);
      message = tr('Download requested. Reload to check the subtitle list.');
    }
    const latest = await inspect(view.id);
    if (latest.version !== view.version || actionId === 'uploadSubtitle'
      && !latest.choices.some(option => option.value === values.subtitleLanguage)) throw new Error('configuration-changed');
    if (!(await authorize())[permission]) throw new Error('forbidden');
    if (view.used) throw new Error('configuration-changed');
    view.used = true;
    await (latest.review?.write ?? request)(route, init);
    return { outcome: 'completed', message };
  }

  return { owns, links, load, act, reset() { next = undefined; } };
}
