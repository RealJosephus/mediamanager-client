// @ts-check
import { action } from './media-browser-controls.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ Id: string, Name?: string, ProviderChannelId?: string, ProviderChannelName?: string }} Channel */
/** @typedef {{ Name: string, Value: string }} Pair */
/** @typedef {{ Id: string, Type: string }} Guide */
/** @typedef {{ id: string, name: string, type: string }} Target */

/** @param {unknown} data @returns {Channel[]} */
function channels(data) {
  if (!Array.isArray(data)) throw Error('response');
  const seen = new Set();
  for (const row of data) {
    if (typeof row?.Id !== 'string' || !row.Id.trim() || seen.has(row.Id.toLowerCase())
      || [row.Name, row.ProviderChannelId, row.ProviderChannelName].some(value => value != null && typeof value !== 'string'))
      throw Error('response');
    seen.add(row.Id.toLowerCase());
  }
  return data;
}

/** @param {string | null | undefined} value */
function display(value) {
  const text = value?.trim();
  return text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : '';
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {(target: Target) => Promise<{source: string, write: import('./media-browser-admin.mjs').AdminRequest}>} validate */
export function channelMappings(tr, request, validate) {
  let revision = 0;
  let lastIdentity = '', draftKey = '';
  /** @param {Channel} item @param {number} index */
  const label = (item, index) => display(item.Name) || '#' + tr.number(index + 1);
  /** @type {Map<string, Target>} */
  const guides = new Map();
  /** @type {Map<string, { guide: Target, tuner: string }>} */
  const pages = new Map();
  /** @type {{ page: string, selection: Awaited<ReturnType<typeof select>>['selection'], revision: number } | undefined} */
  let active;

  /** @param {Guide[]} entries @param {(guide: Guide) => string} title */
  function links(entries, title) {
    guides.clear();
    pages.clear();
    lastIdentity = '';
    active = undefined;
    return entries.map(row => {
      const value = 'live-map:' + ++revision, name = title(row);
      guides.set(value, { id: row.Id, type: row.Type, name });
      return { value, label: tr('Map channels') + ' · ' + name };
    });
  }

  /** @param {Target} guide */
  async function readMappings(guide) {
    const { source, write } = await validate(guide);
    const query = new URLSearchParams({ ProviderId: guide.id });
    const data = await (await request('LiveTv/ChannelMappingOptions?' + query, { timeoutMs: 120000 })).json();
    /** @type {Pair[]} */
    const pairs = data?.Mappings ?? [];
    if (!Array.isArray(pairs) || pairs.some(pair => typeof pair?.Name !== 'string' || typeof pair.Value !== 'string')
      || new Set(pairs.map(pair => pair.Name.toLowerCase())).size !== pairs.length) throw Error('response');
    return { source, write, pairs, tuners: channels(data?.TunerChannels), providers: channels(data?.ProviderChannels) };
  }

  /** @param {string} page */
  async function select(page) {
    const link = pages.get(page);
    if (!link) throw Error('configuration-changed');
    const { guide, tuner } = link;
    const { source, write, pairs, tuners, providers } = await readMappings(guide);
    const index = tuners.findIndex(item => item.Id === tuner);
    const channel = tuners[index];
    if (!channel || pages.get(page) !== link) throw Error('configuration-changed');
    const pair = pairs.find(item => item.Name.toLowerCase() === tuner.toLowerCase());
    // Sending the tuner's own ID always removes the override in Jellyfin.
    const choices = providers.filter(item => item.Id.toLowerCase() !== tuner.toLowerCase());
    return { selection: { source, guide, channel, name: label(channel, index), pair, choices }, write };
  }

  /** @param {string} page @returns {Promise<State>} */
  async function load(page) {
    const grant = ++revision;
    active = undefined;
    const guide = guides.get(page);
    if (guide) {
      const { tuners } = await readMappings(guide);
      if (grant !== revision || guides.get(page) !== guide) throw Error('configuration-changed');
      pages.clear();
      const links = tuners.map((channel, index) => {
        const value = page + ':' + grant + ':' + index;
        pages.set(value, { guide, tuner: channel.Id });
        return { value, label: [label(channel, index), display(channel.ProviderChannelName)].filter(Boolean).join(' → ') };
      });
      return { schema: { version: 1, sections: [{ id: 'channels', title: guide.name, fields: links.length ? [] : [
        { id: 'empty', kind: 'status-card', label: tr('Map channels'), statusKey: 'server:noEntries' },
      ] }] }, pages: links, values: {}, baselineSnapshot: { page } };
    }
    const { selection } = await select(page);
    if (grant !== revision) throw Error('configuration-changed');
    const { channel, choices, pair, name } = selection;
    const options = choices.map((item, index) => ({ value: String(index), label: label(item, index) }));
    const selected = pair ? choices.findIndex(item => item.Id.toLowerCase() === pair.Value.toLowerCase()) : -1;
    const current = display(channel.ProviderChannelName || choices.find(item => item.Id === channel.ProviderChannelId)?.Name);
    if (pair && selected < 0) options.push({ value: 'previous', label: tr('Unavailable guide channel') });
    options.unshift({ value: 'auto', label: tr('Automatic matching') });
    const value = !pair ? 'auto' : selected < 0 ? 'previous' : String(selected);
    // The form uses positional options. Changing their order must revoke an
    // outstanding draft instead of assigning the entry now at that position.
    const identity = JSON.stringify([page, channel.Id, choices.map(item => item.Id), selected < 0 ? pair?.Value : undefined]);
    if (identity !== lastIdentity) draftKey = 'mapping-' + grant;
    lastIdentity = identity;
    active = { page, revision: grant, selection };
    return { schema: { version: 1, sections: [{ id: 'mapping', title: name, fields: [
      { id: 'current', kind: 'status-card', label: tr('Current guide channel'), ...!current && { statusKey: 'server:noEntries' } },
      { id: 'guideChannel', kind: 'select', label: tr('Guide channel'), options, required: true },
      action('mapChannel', tr('Save channel mapping'), tr('Update the guide for {name}?', { name })),
    ] }] }, values: { current, guideChannel: value }, editableFields: [],
      actionDraftKeys: { guideChannel: draftKey }, baselineSnapshot: { page, revision: grant } };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline) {
    const editor = active;
    if (!editor || editor.page !== baseline.page || baseline.revision !== editor.revision) throw Error('configuration-changed');
    const value = inputs.guideChannel;
    if (id !== 'mapChannel' || Object.keys(inputs).length !== 1 || typeof value !== 'string') throw Error('forbidden');
    const { choices, guide, channel, pair } = editor.selection;
    const target = choices.find((_, index) => String(index) === value);
    const unchanged = value === 'previous' && pair && !choices.some(item => item.Id.toLowerCase() === pair.Value.toLowerCase());
    if (!target && value !== 'auto' && !unchanged) throw Error('forbidden');
    const { selection: latest, write } = await select(editor.page);
    if (active !== editor || JSON.stringify(latest) !== JSON.stringify(editor.selection)) throw Error('configuration-changed');
    active = undefined;
    // Repeating a saved pair toggles it off. Never retry a write, even on a lost response.
    if (!unchanged && target?.Id.toLowerCase() !== pair?.Value.toLowerCase()) {
      const body = { ProviderId: guide.id, TunerChannelId: channel.Id, ProviderChannelId: target?.Id ?? channel.Id };
      const result = await (await write('LiveTv/ChannelMappings', {
        method: 'POST', body: JSON.stringify(body), timeoutMs: 120000,
      })).json();
      const { selection: after } = await select(editor.page);
      if (result?.Id !== channel.Id || after.pair?.Value !== target?.Id
        || (target && after.channel.ProviderChannelId !== target.Id)) throw Error('configuration-changed');
    }
    return { outcome: 'completed', message: tr('Channel mapping saved.') };
  }

  return { links, load, act };
}
