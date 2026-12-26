// @ts-check
import { action } from './media-browser-controls.mjs';
import { display, json, record, rows } from './media-browser-values.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('./media-browser-values.mjs').WireObject} Wire */
/** @typedef {(key: string, values?: Record<string, string | number>) => string} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {{ id: string; key: string; index: number; reorder: boolean }} Target */
/** @typedef {{ target: Target; provider?: string }} Link */
/** @typedef {{ id: string; name: string }} Choice */

const path = 'LiveTv/Manage/Channels';
const limit = 48;
export const channelList = 'live-channels';
const details = 'live-station:';
const statuses = ['', 'AutoMapped', 'ManuallyMapped', 'Unmapped'];
const changed = () => Error('configuration-changed');
const forbidden = () => Error('forbidden');

/** @param {unknown} value */
function label(value) {
  const name = display(value);
  return /(?:[a-z][a-z0-9+.-]*:\/\/|^(?:[a-z]:)?[\\/])/i.test(name) ? '' : name;
}
/** @param {unknown} value */
function id(value) {
  if (typeof value !== 'string' || value.length > 1024 || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw Error('response');
  return value;
}
/** @param {unknown} value */
function optional(value) { return value == null || value === '' ? '' : id(value); }
/** @param {unknown} value */
function index(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2147483647) throw Error('response');
  return value;
}
/** @param {Wire} entry @param {number} position */
function station(entry, position) {
  const item = id(entry.Id), key = id(entry.ManagementId);
  if (!/^(?:\d+|[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(item) ||
    entry.Type !== 'ChannelManagementInfo' || typeof entry.Disabled !== 'boolean') throw Error('response');
  const order = index(entry.SortIndexNumber ?? position);
  const number = label(entry.ChannelNumber);
  const name = [number, label(entry.Name)].filter(Boolean).join(' ') || '#' + (order + 1);
  return { id: item, key, index: order, name, disabled: entry.Disabled, tuner: label(entry.TunerName),
    up: entry.CanMoveUp !== false, down: entry.CanMoveDown !== false, reorder: entry.CanReorder !== false && entry.SortIndexNumber != null,
    guide: label(entry.ListingsChannelName), provider: optional(entry.ListingsProviderId), channel: optional(entry.ListingsChannelId) };
}

/** @param {unknown} data @param {boolean} provider */
function choices(data, provider) {
  const seen = new Set();
  return rows(data, provider ? 2048 : 50000).map((entry, i) => {
    const key = id(entry.Id);
    if (seen.has(key)) throw Error('response');
    seen.add(key);
    const name = [label(entry.Name), provider ? label(entry.ListingsId) : ''].filter(value => value && value !== key).join(' · ');
    return { id: key, name: name || '#' + (i + 1) };
  });
}

/** @param {string | undefined} page */
export const channelDirectory = page => page === channelList || !!page?.startsWith(channelList + ':');
/** @param {Request} request
 * @param {string | undefined} userId @param {string} serverId
 * @param {Translate} tr @param {() => Promise<Request>} [reviewMapping] */
export function channelAdministration(request, userId, serverId, tr, reviewMapping) {
  /** @type {Map<string, Link>} */
  const links = new Map();
  let grant = 0, lastDraft = '', draftKey = '';
  /** @param {string} route */
  const read = async route => json(await request(route, { cache: 'no-store' }));
  /** @param {number} start @param {number} size @param {string} [filter] */
  async function inventory(start, size, filter = '') {
    const params = new URLSearchParams({ SortBy: 'DefaultChannelOrder', SortOrder: 'Ascending', StartIndex: String(start),
      Limit: String(size), EnableTotalRecordCount: 'true' });
    if (filter) params.set('ChannelMappingStatus', filter);
    const result = await read(path + '?' + params);
    if (!record(result)) throw Error('response');
    const total = index(result.TotalRecordCount), ids = new Set(), keys = new Set();
    const items = rows(result.Items, size).map((item, i) => {
      if (item.ServerId && item.ServerId !== serverId) throw changed();
      const entry = station(item, start + i);
      if (ids.has(entry.id) || keys.has(entry.key) || (!filter && entry.index !== start + i)) throw Error('response');
      ids.add(entry.id); keys.add(entry.key);
      return entry;
    });
    if (items.length !== Math.max(0, Math.min(size, total - start))) throw changed();
    return { total, items };
  }

  /** @param {State} state */
  async function attach(state) {
    links.clear();
    if (!state.schema.sections.some(section => /^TunerHosts:\d+$/.test(section.id))) return state;
    try { await inventory(0, 1); }
    catch (error) {
      if (error instanceof Error && 'status' in error && [404, 405, 500, 501, 503].some(status => status === error.status)) return state;
      throw error;
    }
    return { ...state, pages: [...state.pages ?? [], { value: channelList, label: tr('Manage channels') }] };
  }

  /** @param {string} page @param {Readonly<Wire>} [query] @returns {Promise<State>} */
  async function directory(page, query) {
    const start = page === channelList ? 0 : Number(page.slice(channelList.length + 1));
    if (!Number.isSafeInteger(start) || start < 0 || start % limit !== 0 || start > 2147483647) throw forbidden();
    if (query && (!record(query) || Object.keys(query).some(key => key !== 'mapping'))) throw Error('invalid-setting');
    const filter = query?.mapping ?? 'all';
    const options = [
      { value: 'all', label: tr('All channels') }, { value: 'automatic', label: tr('Automatic matching') },
      { value: 'manual', label: tr('Manually mapped') }, { value: 'unmapped', label: tr('No guide mapping') },
    ];
    const option = options.findIndex(item => item.value === filter);
    if (option < 0) throw Error('invalid-setting');
    const { items, total } = await inventory(start, limit, statuses[option]);
    links.clear();
    /** @type {NonNullable<State['pages']>[number][]} */
    const pages = [];
    /** @param {number} offset @param {string} title */
    function more(offset, title) {
      pages.push({ value: offset ? channelList + ':' + offset : channelList, label: title, carryQuery: true });
    }
    if (start) more(Math.max(0, Math.min(start - limit, Math.floor(Math.max(0, total - 1) / limit) * limit)), tr('Previous page'));
    for (const item of items) {
      const value = details + ++grant;
      links.set(value, { target: { id: item.id, key: item.key, index: item.index, reorder: option === 0 } });
      pages.push({ value, label: [item.name, item.tuner, item.guide, item.disabled && tr('Disabled')].filter(Boolean).join(' · ') });
    }
    if (start + items.length < total) more(start + limit, tr('Next page'));
    return { schema: { version: 1, sections: [
      { id: 'channels', title: tr('Manage channels'), fields: [{ id: 'summary', kind: 'status-card',
        label: tr('Live TV channels'), ...!items.length && { statusKey: 'server:noEntries' } }] },
      { id: 'filters', title: tr('Guide channel'), fields: [{ id: 'mapping', kind: 'select', label: tr('Guide channel'), options, required: true }] },
    ] }, pages, values: { mapping: filter, summary: items.length ? (start + 1) + '–' + (start + items.length) + ' / ' + total : '' },
    query: { section: 'filters', results: 'channels', applyLabel: tr('Apply filters'), resetLabel: tr('Reset filters') },
    editableFields: [], baselineSnapshot: {} };
  }

  /** @param {Target} target @param {number} [position] */
  async function lookup(target, position = target.index) {
    const { items, total } = await inventory(position, 1);
    const item = items[0];
    if (!item || item.id !== target.id || item.key !== target.key) throw changed();
    return { item, total };
  }

  /** @param {Link} link */
  async function review(link) {
    const { target, provider } = link;
    const { item, total } = await lookup(target);
    /** @type {Choice[]} */
    let guides = [];
    /** @type {Choice[]} */
    let channels = [];
    let selected = item.provider, mapped = item.channel;
    if (!item.disabled) {
      const [detail, options] = await Promise.all([
        userId ? read('Users/' + encodeURIComponent(userId) + '/Items/' + item.id + '?Fields=ChannelMappingInfo&ExcludeFields=Chapters,MediaSources,MediaStreams,Subviews') : undefined,
        read('LiveTv/ListingProviders?' + new URLSearchParams({ ChannelId: item.id })),
      ]);
      // An administrator key has no user library. The management record
      // already carries both assignment IDs for these connections.
      if (userId) {
        if (!record(detail) || detail.Id !== item.id || detail.Type !== 'TvChannel' || detail.ManagementId !== item.key ||
          detail.ServerId && detail.ServerId !== serverId) throw changed();
        selected = optional(detail.ListingsProviderId);
        mapped = optional(detail.ListingsChannelId);
        if (item.provider && item.provider !== selected || item.channel && item.channel !== mapped) throw changed();
      }
      guides = choices(options, true);
      if (provider) {
        if (!guides.some(choice => choice.id === provider)) throw changed();
        const data = await read('LiveTv/ChannelMappingOptions?' + new URLSearchParams({ ProviderId: provider }));
        if (!record(data)) throw Error('response');
        channels = choices(data.ProviderChannels, false);
      }
    } else if (provider) throw changed();
    return { item, total, guides, channels, selected, mapped };
  }

  /** @param {string} page */
  async function editor(page) {
    const stored = links.get(page);
    if (!stored) throw changed();
    const link = stored;
    const mappingWrite = await reviewMapping?.();
    const prior = await review(link);
    if (links.get(page) !== link) throw changed();
    const { item, total, guides, channels, selected, mapped } = prior;
    const { target, provider } = link;
    const name = item.name;
    /** @type {Field[]} */
    const fields = [{ id: 'status', kind: 'status-card', label: tr('Status') }];
    /** @type {Wire} */
    const values = { status: item.disabled ? tr('Disabled') : tr('Enabled') };
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    /** @type {NonNullable<State['pages']>[number][]} */
    const pages = [];
    if (!item.disabled) {
      fields.push({ id: 'current', kind: 'status-card', label: tr('Current guide channel') });
      values.current = item.guide || (mapped ? tr('Unavailable guide channel') : tr('No guide mapping'));
    }
    if (provider) {
      const options = channels.map((choice, i) => ({ value: 'option.' + i, label: choice.name }));
      const current = selected === provider ? channels.findIndex(choice => choice.id === mapped) : -1;
      if (options.length) {
        const identity = JSON.stringify([page, item.key, provider, channels.map(choice => choice.id)]);
        if (identity !== lastDraft) { draftKey = 'channel.' + ++grant; lastDraft = identity; }
        actionDraftKeys.guideChannel = draftKey;
        values.guideChannel = current >= 0 ? 'option.' + current : '';
        fields.push({ id: 'guideChannel', kind: 'select', label: tr('Guide channel'), options, required: true },
          action('mapChannel', tr('Save channel mapping'), tr('Update the guide for {name}?', { name })));
      } else fields.push({ id: 'empty', kind: 'status-card', label: tr('Guide channel'), statusKey: 'server:noEntries' });
    } else {
      fields.push(item.disabled ? action('enable', tr('Enable channel'), tr('Enable {name}?', { name }))
        : action('disable', tr('Disable channel'), tr('Disable {name}?', { name })));
      if (target.reorder && item.reorder && item.up && item.index > 0) {
        fields.push(action('up', tr('Move up'), tr('Move {name} up one position?', { name })));
      }
      if (target.reorder && item.reorder && item.down && item.index + 1 < total) {
        fields.push(action('down', tr('Move down'), tr('Move {name} down one position?', { name })));
      }
      if (!item.disabled && selected && selected !== 'none') {
        fields.push(action('unmap', tr('Remove guide mapping'), tr('Stop importing guide data for {name}?', { name })));
      }
      for (const [key, entry] of links) if (entry.provider) links.delete(key);
      for (const guide of guides) {
        const value = details + ++grant;
        links.set(value, { target, provider: guide.id });
        pages.push({ value, label: tr('Map channels') + ' · ' + guide.name });
      }
    }
    /** @type {State} */
    const state = { schema: { version: 1, sections: [{ id: 'station', title: name, fields }] }, values,
      pages, editableFields: [], baselineSnapshot: {}, actionDraftKeys };

    /** @param {string} command @param {Readonly<Wire>} input @param {() => void} consume */
    async function act(command, input, consume) {
      if (!fields.some(field => field.id === command && field.kind === 'danger-action') ||
        !record(input) || Object.keys(input).some(field => field !== 'guideChannel' || !provider)) throw forbidden();
      const choice = channels.find((_, i) => input.guideChannel === 'option.' + i);
      if (provider && !choice) throw forbidden();
      if (links.get(page) !== link || JSON.stringify(await review(link)) !== JSON.stringify(prior) ||
        links.get(page) !== link) throw changed();
      consume();
      const base = path + '/' + item.id + '/';
      if (command === 'disable' || command === 'enable') {
        const disabled = command === 'disable';
        const query = new URLSearchParams({ ManagementId: item.key, Disabled: String(disabled) });
        const updated = await json(await request(base + 'Disabled?' + query, { method: 'POST' }));
        if (!record(updated) || updated.Id !== item.id || updated.Disabled !== disabled ||
          (await lookup(target)).item.disabled !== disabled) throw changed();
      } else if (command === 'up' || command === 'down') {
        const position = item.index + (command === 'up' ? -1 : 1);
        const query = new URLSearchParams({ ManagementId: item.key, NewIndex: String(position) });
        await request(base + 'SortIndex?' + query, { method: 'POST' });
        await lookup(target, position);
        target.index = position;
      } else {
        const next = provider ?? 'none', channel = choice?.id ?? '';
        if (selected !== next || channel !== mapped) {
          const fields = { providerId: next, tunerChannelId: item.key, providerChannelId: channel };
          await json(mappingWrite
            ? await mappingWrite('LiveTv/ChannelMappings', { method: 'POST', body: JSON.stringify(fields) })
            : await request('LiveTv/ChannelMappings', { method: 'POST', body: new URLSearchParams(fields).toString(),
              headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } }));
          const saved = await review(link);
          if (saved.selected !== next || saved.mapped !== channel) throw changed();
        }
      }
      return { outcome: /** @type {const} */ ('completed'), message: provider || command === 'unmap'
        ? tr('Channel mapping saved.') : tr('Channel updated.') };
    }
    return { state, act };
  }
  return { attach, directory, editor, details, channelDirectory };
}
