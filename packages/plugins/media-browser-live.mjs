// @ts-check
import { fieldValueIssue, isInputField, isUiFieldVisible } from '../plugin-sdk/src/ui-values.ts';
import { action, configurationPath } from './media-browser-controls.mjs';
import { channelMappings } from './media-browser-mappings.mjs';
import { guideLineups } from './media-browser-lineups.mjs';
import { configuredDevice, deviceIdentity, discoverTuners, tunerTemplate } from './media-browser-tuners.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ Id: string, Type: string, FriendlyName?: string, Url?: string, Path?: string, [key: string]: unknown }} Entry */
/** @typedef {{ TunerHosts: Entry[], ListingProviders: Entry[] }} Sources */
/** @typedef {keyof Sources} Group */
/** @typedef {import('./media-browser-tuners.mjs').Device} Device */
/** @typedef {{ group: Group, section: Section, prefix: string, type: string, row?: Entry, device?: Device, tunerKeys: Map<string, string> }} Editor */

const tuner = 'TunerHosts', guide = 'ListingProviders';
const tunerSettings = {
  AllowHWTranscoding: 'Allow hardware transcoding', AllowFmp4TranscodingContainer: 'Allow fragmented MP4',
  AllowStreamSharing: 'Share live streams', EnableStreamLooping: 'Loop streams',
  IgnoreDts: 'Ignore DTS timestamps', ReadAtNativeFramerate: 'Read at the native frame rate',
  ImportFavoritesOnly: 'Import favorites only',
  PreferEpgChannelImages: 'Prefer guide channel images', PreferEpgChannelNumbers: 'Prefer guide channel numbers',
  AllowMappingByNumber: 'Match channels by number', ImportGuideData: 'Import guide data',
};
const categories = {
  MovieCategories: 'Movie categories', KidsCategories: 'Kids categories',
  SportsCategories: 'Sports categories', NewsCategories: 'News categories',
};

/** @param {unknown} value @returns {value is string[]} */
function strings(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** @param {Entry | Device} row */
function displayName(row) {
  const name = row.FriendlyName;
  return name && name !== row.Url && name !== row.Path && name !== row.Id && name !== row.DeviceId &&
    !/[?&=/:\\]/.test(name) ? name : '';
}

/** @param {unknown} value */
function text(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f]/.test(value)) throw Error('invalid-setting');
  return value.trim();
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{postDeletes?: boolean, listingCatalog?: boolean, mapChannels?: boolean, tunerDefaults?: boolean,
 * legacyDiscovery?: boolean, reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration}} options */
export function liveSourceAdmin(tr, request, { postDeletes = false, listingCatalog = false, mapChannels = true,
  tunerDefaults = false, legacyDiscovery = false, reviewConfiguration }) {
  let revision = 0;
  let nextDraft = 0;
  /** @type {Map<string, string>} */
  let tunerTokens = new Map();
  /** @type {Map<string, string>} */
  let identities = new Map();
  /** @type {Map<string, Editor>} */
  let editors = new Map();
  /** @type {Entry[]} */
  let tuners = [];
  const lineups = guideLineups(tr, request, async () => {
    const [review, available] = await Promise.all([read(), types(guide)]);
    if (!available.has('schedulesdirect')) throw Error('configuration-changed');
    return review;
  }, displayName);
  const mappings = channelMappings(tr, request, async target => {
    const [{ sources: current, write }, available] = await Promise.all([read(), types(guide)]);
    const provider = current.ListingProviders.find(row => row.Id === target.id && row.Type === target.type);
    if (!provider || !available.has(target.type.toLowerCase())) throw Error('configuration-changed');
    return { source: JSON.stringify([provider, current.TunerHosts]), write };
  });

  /** @returns {Promise<{sources: Sources, write: import('./media-browser-admin.mjs').AdminRequest}>} */
  async function read() {
    const path = configurationPath('LiveTv');
    const review = await reviewConfiguration?.(path);
    const record = review ? review.document : await (await request(path)).json();
    /** @param {Group} key @returns {Entry[]} */
    function list(key) {
      const values = record?.[key] ?? [];
      if (!Array.isArray(values) || values.some(row => typeof row?.Id !== 'string' || !row.Id.trim()
        || typeof row.Type !== 'string' || !row.Type || (row.FriendlyName != null && typeof row.FriendlyName !== 'string'))
        || new Set(values.map(row => row.Id.toLowerCase())).size !== values.length) throw Error('response');
      return values;
    }
    if (!Array.isArray(record?.TunerHosts) && !Array.isArray(record?.ListingProviders)) throw Error('response');
    return { sources: { TunerHosts: list(tuner), ListingProviders: list(guide) }, write: review?.write ?? request };
  }

  /** @param {Group} group */
  async function types(group) {
    // Jellyfin ships both guide readers and has no provider discovery route.
    if (group === guide && !listingCatalog) return new Set(['xmltv', 'schedulesdirect']);
    const rows = await (await request(group === tuner ? 'LiveTv/TunerHosts/Types' : 'LiveTv/ListingProviders/Available')).json();
    if (!Array.isArray(rows) || rows.some(entry => typeof entry?.Id !== 'string' || !entry.Id.trim())) throw Error('response');
    return new Set(rows.map(entry => entry.Id.toLowerCase()));
  }

  /** @param {boolean} [discover] @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminState>} */
  async function load(discover = false) {
    const devices = discover ? await discoverTuners(request, legacyDiscovery) : [];
    const [{ sources: record }, supported, listings] = await Promise.all([read(), types(tuner), discover ? new Set() : types(guide)]);
    const additions = discover ? [] : ['m3u', 'hdhomerun'].filter(type => supported.has(type));
    const jellyfin = additions.length && !tunerDefaults
      ? (await (await request('System/Info/Public', { cache: 'no-store' })).json())?.Version : null;
    const defaults = new Map(await Promise.all(additions.map(async type =>
      /** @type {const} */ ([type, await tunerTemplate(request, type, jellyfin)]))));
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    /** @type {Map<string, string>} */
    const currentIdentities = new Map();
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Map<string, Editor>} */
    const next = new Map();
    /** @type {Section[]} */
    const sections = [];
    const accounts = record.ListingProviders.filter(row => row.Type.toLowerCase() === 'schedulesdirect');
    /** @type {Map<string, string>} */
    const currentTokens = new Map();
    /** @param {string} id */
    function tunerToken(id) {
      const token = currentTokens.get(id) ?? tunerTokens.get(id) ?? 'tuner.' + ++nextDraft;
      currentTokens.set(id, token);
      return token;
    }
    const ordinals = new Map([...record.TunerHosts.map((row, i) => /** @type {const} */ ([row, i + 1])),
      ...record.ListingProviders.map((row, i) => /** @type {const} */ ([row, i + 1]))]);
    /** @param {Entry} row */
    const sourceTitle = row => row.Type.toLowerCase() === 'schedulesdirect'
      ? 'Schedules Direct · ' + (displayName(row) || '#' + tr.number(accounts.indexOf(row) + 1))
      : row.Type.toUpperCase() + ' · ' + (displayName(row) || '#' + tr.number(ordinals.get(row) ?? 1));
    /** @param {Group} group @param {string} type @param {string} index @param {Entry} [row] @param {Device} [device] */
    function editor(group, type, index, row, device) {
      const key = group + ':' + index;
      const prefix = key + ':';
      const family = type === 'hdhomerun' ? 'HDHomeRun' : type.toUpperCase();
      const source = row ? sourceTitle(row) : device
        ? [family, displayName(device), '#' + tr.number(sections.length + 1)].filter(Boolean).join(' · ') : family;
      const name = row ? source : tr('Add {type}', { type: source });
      /** @type {Field[]} */
      const fields = [];
      const section = { id: key, title: name, fields };
      /** @type {Map<string, string>} */
      const tunerKeys = new Map();
      const entry = { group, type, prefix, section, row, device, tunerKeys };
      /** @param {Field} field @param {unknown} value */
      function add(field, value) {
        const id = prefix + field.id;
        fields.push({ ...field, id });
        values[id] = value;
        if (field.kind !== 'secret' && field.id !== 'clearAgent' && field.id !== 'clearReferrer') {
          // Display ordinals are not identities. Keep the actual source and
          // option IDs in the plugin even when several rows share a name.
          const identity = JSON.stringify([group, type, row?.Id ?? (device && deviceIdentity(device)), field.id,
            field.options?.map(option => option.value).sort()]);
          const token = identities.get(identity) ?? 'source-' + ++nextDraft;
          currentIdentities.set(identity, token);
          actionDraftKeys[id] = token;
        }
      }
      const editable = group === guide ? type === 'xmltv' && listings.has(type)
        : supported.has(type) && (device || type === 'm3u' || type === 'hdhomerun');
      if (editable) {
        // Never put stored subscription URLs, passwords or request headers in the form.
        if (!device) {
          const file = type === 'm3u' || type === 'xmltv';
          const fieldId = prefix + 'useServerFile';
          if (file) add({ id: 'useServerFile', kind: 'switch', label: tr('Browse files on the server') }, false);
          add({ id: group === tuner ? 'Url' : 'Path', kind: 'secret', required: !row,
            ...(file && { visibleWhen: { fieldId, equals: false } }),
            label: row ? tr('New path or URL (blank to keep)') : tr('Server path or URL') }, '');
          if (file) add({ id: 'serverFile', kind: 'file-picker', required: true, label: tr('Server path'),
            visibleWhen: { fieldId, equals: true } }, '');
        }
        if (group === tuner) {
          const settings = row ?? device ?? defaults.get(type) ?? {};
          add({ id: 'FriendlyName', kind: 'text', label: tr('Display name') }, row ? displayName(row) : device ? displayName(device) : '');
          if (type === 'm3u') add({ id: 'TunerCount', kind: 'number', label: tr('Simultaneous streams (0 for unlimited)'),
            min: 0, max: 2147483647, step: 1, required: true }, settings.TunerCount ?? 0);
          for (const [id, label] of Object.entries(tunerSettings)) {
            if (typeof settings[id] !== 'boolean' || (id === 'ImportFavoritesOnly' && type === 'm3u')) continue;
            add({ id, label: tr(label), kind: 'switch' }, settings[id]);
          }
          if (typeof settings.FallbackMaxStreamingBitrate === 'number') add({ id: 'FallbackMaxStreamingBitrate',
            label: tr('Fallback bitrate (bit/s)'), kind: 'number', min: 0, max: 2147483647, step: 1, required: true }, settings.FallbackMaxStreamingBitrate);
          if (type === 'm3u' && Object.hasOwn(settings, 'Referrer')) {
            add({ id: 'Referrer', label: row ? tr('New referrer (blank to keep)') : tr('Referrer'), kind: 'secret' }, '');
            if (row?.Referrer) add({ id: 'clearReferrer', label: tr('Remove referrer'), kind: 'switch' }, false);
          }
        } else {
          const selected = row?.EnabledTuners ?? [];
          if (!strings(selected)) throw Error('response');
          const choices = record.TunerHosts.map(host => {
            const value = tunerToken(host.Id);
            tunerKeys.set(value, host.Id);
            return { value, label: sourceTitle(host) };
          });
          let missing = 0;
          for (const id of selected) {
            const value = tunerToken(id);
            if (tunerKeys.has(value)) continue;
            tunerKeys.set(value, id);
            choices.push({ value, label: tr('Unavailable') + ' · #' + tr.number(++missing) });
          }
          if (choices.length) {
            add({ id: 'EnableAllTuners', label: tr('Use for all tuners'), kind: 'switch' }, row?.EnableAllTuners ?? true);
            add({ id: 'EnabledTuners', label: tr('Selected tuners'), kind: 'multiselect', options: choices,
              visibleWhen: { fieldId: prefix + 'EnableAllTuners', equals: false }, required: true }, selected.map(tunerToken));
          }
          for (const [id, label] of Object.entries(categories)) {
            const items = row?.[id];
            if (strings(items) && !items.some(value => value.includes('|'))) {
              add({ id, label: tr(label) + ' ( | )', kind: 'text' }, items.join('|'));
            }
          }
          if (row) add({ id: 'MoviePrefix', label: tr('Movie prefix'), kind: 'text' }, row.MoviePrefix ?? '');
        }
        if (type === 'm3u' || type === 'xmltv') {
          add({ id: 'UserAgent', label: row ? tr('New user agent (blank to keep)') : 'User-Agent', kind: 'secret' }, '');
          if (row?.UserAgent) add({ id: 'clearAgent', label: tr('Remove custom user agent'), kind: 'switch' }, false);
        }
        const id = 'save:' + key;
        next.set(id, entry);
        fields.push(action(id, row ? tr('Update source') : name, tr('Validate and save {name}?', { name: source })));
      }
      if (row) {
        const id = 'remove:' + key;
        next.set(id, entry);
        fields.push(action(id, tr('Remove source'), tr('Remove {name} from live TV?', { name })));
      }
      sections.push(section);
    }
    for (const type of additions) editor(tuner, type, type);
    if (listings.has('xmltv')) editor(guide, 'xmltv', 'xmltv');
    if (discover) {
      for (const device of devices) {
        const type = device.Type.toLowerCase();
        if (!supported.has(type) || configuredDevice(device, record.TunerHosts)) continue;
        editor(tuner, type, 'device-' + sections.length, undefined, device);
      }
    } else for (const group of /** @type {const} */ ([tuner, guide])) {
      record[group].forEach((row, i) => editor(group, row.Type.toLowerCase(), String(i), row));
    }
    const guides = record.ListingProviders.filter(row => listings.has(row.Type.toLowerCase()));
    const mappable = mapChannels ? guides.filter(row => row.Type.toLowerCase() !== 'schedulesdirect' || row.ListingsId) : [];
    const pages = [...mappings.links(mappable, sourceTitle), ...lineups.links(accounts, listings.has('schedulesdirect'), sourceTitle)];
    if (!discover && supported.size) pages.push({ value: 'live-discover', label: tr('Discover new tuners') });
    const heading = discover ? tr('Discover new tuners') : tr('Live TV sources');
    if (!sections.length) sections.push({ id: 'empty', title: heading, fields: pages.length ? [] : [
      { id: 'empty', kind: 'status-card', label: heading, statusKey: 'server:noEntries' },
    ] });
    editors = next;
    tunerTokens = currentTokens;
    identities = currentIdentities;
    tuners = record.TunerHosts;
    return { schema: { version: 1, sections }, values, editableFields: [], actionDraftKeys, pages,
      baselineSnapshot: { page: discover ? 'live-discover' : 'live-sources', revision: ++revision } };
  }

  /** @param {Editor} entry @param {Snapshot} inputs */
  function payload({ section, prefix, row, device, type, group, tunerKeys }, inputs) {
    /** @type {Record<string, unknown>} */
    const body = row ? { ...row } : device ? { Type: device.Type, Url: device.Url, DeviceId: device.DeviceId,
      TunerCount: device.TunerCount, Source: device.Source } : { Type: type };
    const draft = { [prefix + 'useServerFile']: false, ...inputs };
    const fields = section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft));
    if (Object.keys(inputs).some(key => !fields.some(field => field.id === key))) throw Error('forbidden');
    for (const field of fields) {
      const key = field.id.slice(prefix.length), value = inputs[field.id];
      if (fieldValueIssue(field, value)) throw Error('invalid-setting');
      if (value === undefined || key === 'clearAgent' || key === 'clearReferrer' || key === 'useServerFile'
        || (row && key === 'FriendlyName' && value === displayName(row))) continue;
      if (field.kind === 'file-picker') {
        body[group === tuner ? 'Url' : 'Path'] = value;
      } else if (field.kind === 'secret') {
        const path = text(value);
        if (path) body[key] = path;
      } else if (key === 'EnabledTuners') {
        if (!strings(value) || new Set(value).size !== value.length || value.some(token => !tunerKeys.has(token))) throw Error('invalid-setting');
        body.EnabledTuners = value.map(token => tunerKeys.get(token));
      } else if (Object.hasOwn(categories, key)) {
        const items = text(value);
        body[key] = items ? items.split('|').map(item => item.trim()).filter(Boolean) : [];
      } else if (field.kind === 'text') body[key] = text(value) || null;
      else body[key] = value;
    }
    if (!text(body[group === tuner ? 'Url' : 'Path'])) throw Error('invalid-setting');
    if (inputs[prefix + 'clearAgent'] === true) {
      if (inputs[prefix + 'UserAgent']) throw Error('invalid-setting');
      body.UserAgent = null;
    }
    if (inputs[prefix + 'clearReferrer'] === true) {
      if (inputs[prefix + 'Referrer']) throw Error('invalid-setting');
      body.Referrer = null;
    }
    if (group === guide && inputs[prefix + 'EnableAllTuners'] === true && !row?.EnableAllTuners) body.EnabledTuners = [];
    return body;
  }

  /** @param {Snapshot} baseline @param {string} fieldId */
  function fileField(baseline, fieldId) {
    if (!revision || baseline.revision !== revision || baseline.page !== 'live-sources') throw Error('configuration-changed');
    const editor = editors.get('save:' + fieldId.slice(0, fieldId.lastIndexOf(':')));
    const field = editor?.section.fields.find(item => item.id === fieldId && item.kind === 'file-picker');
    if (!field) throw Error('forbidden');
    return field;
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @param {ReturnType<typeof import('./media-browser-paths.mjs').serverPaths>} paths
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline, paths) {
    if (!revision || baseline.revision !== revision) throw Error('configuration-changed');
    const entry = editors.get(id);
    if (!entry) throw Error('forbidden');
    const { row, group, type, device } = entry;
    if ((device ? 'live-discover' : 'live-sources') !== baseline.page) throw Error('forbidden');
    const deleting = id.startsWith('remove:');
    const body = deleting ? undefined : payload(entry, inputs);
    const file = body && inputs[entry.prefix + 'useServerFile'] === true
      ? fileField(baseline, entry.prefix + 'serverFile') : undefined;
    const pathValue = file && inputs[file.id];
    if (file) {
      if (typeof pathValue !== 'string') throw Error('invalid-setting');
      await paths.validateFile(file, pathValue);
    }
    if (device) {
      const found = (await discoverTuners(request, legacyDiscovery)).find(item => deviceIdentity(item) === deviceIdentity(device));
      if (!found || found.TunerCount !== device.TunerCount || found.Source !== device.Source) throw Error('configuration-changed');
    }
    if (!deleting && !(await types(group)).has(type)) throw Error('configuration-changed');
    const { sources: latest, write } = await read();
    const previous = latest[group].find(item => item.Id === row?.Id);
    if (baseline.revision !== revision || file && !paths.allows(file, pathValue)
      || device && configuredDevice(device, latest.TunerHosts) || JSON.stringify(previous) !== JSON.stringify(row)
      || (group === guide && !deleting && JSON.stringify(latest.TunerHosts) !== JSON.stringify(tuners))) {
      throw Error('configuration-changed');
    }
    // A concurrent submit or a retry after an interrupted response must re-read
    // the list first. A POST without an ID always creates another source.
    revision++;
    editors.clear();
    const path = 'LiveTv/' + group;
    if (deleting && row) {
      await write(path + (postDeletes ? '/Delete' : '') + '?' + new URLSearchParams({ Id: row.Id }),
        { method: postDeletes ? 'POST' : 'DELETE' });
      if ((await read()).sources[group].some(item => item.Id === row.Id)) throw Error('configuration-changed');
      return { outcome: 'completed', message: tr('Source removed.') };
    }
    if (!body) throw Error('forbidden');
    const result = await (await write(path + (group === guide ? '?ValidateListings=true' : ''),
      { method: 'POST', body: JSON.stringify(body), timeoutMs: 120000 })).json();
    if (typeof result?.Id !== 'string' || !result.Id || (row && row.Id !== result.Id)
      || (!row && latest[group].some(item => item.Id === result.Id))) throw Error('response');
    const saved = (await read()).sources[group].find(item => item.Id === result.Id);
    const location = group === tuner ? 'Url' : 'Path';
    if (!saved || saved.Type.toLowerCase() !== type || saved[location] !== result[location]
      || (device && (saved.Url !== device.Url || device.DeviceId && saved.DeviceId !== device.DeviceId))) throw Error('configuration-changed');
    return { outcome: 'completed', message: tr('Source saved.') };
  }

  return { load, act, fileField, mappings, lineups };
}
