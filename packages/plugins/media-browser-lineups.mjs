// @ts-check
import { fieldValueIssue, isInputField, isUiFieldVisible } from '../plugin-sdk/src/ui-values.ts';
import { action } from './media-browser-controls.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {import('./media-browser-live.mjs').Entry} Entry */
/** @typedef {{ id?: string }} Target */
/** @typedef {{ country: string, postal: string }} Region */
/** @typedef {{ id: string, name: string }} Lineup */
/** @typedef {{ page: string, source: string, region: Region, choices: Lineup[] }} Search */
/** @typedef {{ page: string, grant: number, target: Target, source: string, sections: Section[], tuners: string[], search?: Search }} Editor */

const base = 'LiveTv/ListingProviders';
const kind = 'SchedulesDirect';
const label = 'Schedules Direct';

/** @param {unknown} value @returns {value is string} */
function text(value) {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f]/.test(value);
}

/** @param {unknown} data */
function countries(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('response');
  /** @type {Map<string, string>} */
  const choices = new Map();
  for (const [region, rows] of Object.entries(data)) {
    if (region === 'ZZZ') continue;
    if (!Array.isArray(rows)) throw Error('response');
    for (const row of rows) {
      if (!text(row?.shortName) || !text(row?.fullName)) throw Error('response');
      choices.set(row.shortName, row.fullName);
    }
  }
  if (!choices.size) throw Error('response');
  return Array.from(choices, ([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

/** @param {Entry} row */
function selectedTuners(row) {
  const values = row.EnabledTuners ?? [];
  if (!Array.isArray(values) || !values.every(text) || new Set(values).size !== values.length) throw Error('response');
  return values;
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {Request} request
 * @param {() => Promise<{sources: import('./media-browser-live.mjs').Sources, write: Request}>} read
 * @param {(entry: Entry) => string} displayName */
export function guideLineups(tr, request, read, displayName) {
  let revision = 0, lastDraft = '', draft = '';
  /** @type {Map<string, Target>} */
  const targets = new Map();
  /** @type {Editor | undefined} */
  let active;
  /** @type {Search | undefined} */
  let pending;

  /** @param {Entry[]} entries @param {boolean} available @param {(entry: Entry) => string} title */
  function links(entries, available, title) {
    ++revision;
    active = pending = undefined;
    lastDraft = '';
    targets.clear();
    if (!available) return [];
    /** @param {string} title @param {string} [id] */
    function link(title, id) {
      const value = 'live-lineup:' + ++revision;
      targets.set(value, { id });
      return { value, label: title };
    }
    return [link(tr('Add {type}', { type: label })), ...entries.map(row => link(title(row), row.Id))];
  }

  /** @param {string} page */
  async function review(page) {
    const target = targets.get(page);
    if (!target) throw Error('configuration-changed');
    const { sources, write } = await read();
    const row = sources.ListingProviders.find(item => item.Id === target.id && item.Type.toLowerCase() === 'schedulesdirect');
    if ((target.id && !row) || targets.get(page) !== target) throw Error('configuration-changed');
    const hosts = sources.TunerHosts;
    const source = JSON.stringify([row ?? sources.ListingProviders.map(item => item.Id), hosts]);
    return { target, source, hosts, row, write, guides: sources.ListingProviders };
  }

  /** @param {Entry} row @param {Region} region @returns {Promise<Lineup[]>} */
  async function find(row, region) {
    const query = new URLSearchParams({ Id: row.Id, Location: region.postal, Country: region.country });
    const data = await (await request(base + '/Lineups?' + query, { timeoutMs: 120000 })).json();
    if (!Array.isArray(data)) throw Error('response');
    /** @type {Map<string, Lineup>} */
    const choices = new Map();
    for (const item of data) {
      if (!text(item?.Id) || (item.Name != null && typeof item.Name !== 'string')) throw Error('response');
      const name = text(item.Name) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(item.Name) ? item.Name.trim() : '';
      // Different headends can list the same lineup.
      if (!choices.has(item.Id)) choices.set(item.Id, { id: item.Id, name });
    }
    return [...choices.values()];
  }

  /** @param {string} page @returns {Promise<State>} */
  async function load(page) {
    const grant = ++revision;
    active = undefined;
    const { target, source, hosts, row } = await review(page);
    if (grant !== revision) throw Error('configuration-changed');
    /** @type {Section[]} */
    const sections = [];
    /** @type {Record<string, unknown>} */
    const values = { username: '', password: '' };
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    /** @type {string[]} */
    const tuners = [];
    if (pending?.page !== page || pending.source !== source) pending = undefined;
    let search = pending;
    if (row && text(row.Username) && text(row.Password)) {
      const saved = text(row.Country) && text(row.ZipCode) ? { country: row.Country, postal: row.ZipCode } : undefined;
      let options;
      try {
        options = countries(await (await request(base + '/SchedulesDirect/Countries', { timeoutMs: 120000 })).json());
      } catch {
        // Credential replacement must stay reachable during a directory outage.
        sections.push({ id: 'directory', title: tr('Find lineups'), fields: [
          { id: 'unavailable', kind: 'status-card', label: tr('Country list unavailable.') },
          action('retryCountries', tr('Reload countries'), tr('Retry loading the country list?')),
        ] });
      }
      if (options) {
        if (search && !options.some(option => option.value === search?.region.country)) search = undefined;
        const region = search?.region ?? saved;
        const current = options.find(option => option.value === region?.country);
        if (!search && saved && current) {
          try { search = { page, source, region: saved, choices: await find(row, saved) }; }
          catch { values.unavailable = tr('Unable to load saved lineups.'); }
        }
        if (search?.choices.length) {
          const selected = selectedTuners(row);
          const choices = hosts.map((host, i) => {
            tuners.push(host.Id);
            return { value: String(i), label: host.Type.toUpperCase() + ' · ' + (displayName(host) || '#' + tr.number(i + 1)) };
          });
          for (const id of selected) if (!tuners.includes(id)) {
            choices.push({ value: String(tuners.length), label: tr('Unavailable tuner') + ' #' + tr.number(tuners.length + 1) });
            tuners.push(id);
          }
          const items = search.choices.map((item, index) => ({ value: String(index), label: item.name || '#' + tr.number(index + 1) }));
          const index = search.choices.findIndex(item => item.id === row.ListingsId);
          const identity = JSON.stringify([page, search.region, search.choices.map(item => item.id), tuners]);
          if (lastDraft !== identity) draft = 'lineup-' + grant;
          lastDraft = identity;
          items.unshift({ value: 'choose', label: tr('Choose a lineup') });
          /** @type {Field[]} */
          const fields = [{ id: 'lineup', kind: 'select', label: tr('Lineup'), options: items, required: true }];
          values.lineup = index < 0 ? 'choose' : String(index);
          actionDraftKeys.lineup = draft;
          if (choices.length) {
            fields.push({ id: 'all', kind: 'switch', label: tr('Use for all tuners'), required: true },
              { id: 'tuners', kind: 'multiselect', label: tr('Selected tuners'), required: true,
                visibleWhen: { fieldId: 'all', equals: false }, options: choices });
            values.all = row.EnableAllTuners !== false;
            values.tuners = selected.map(id => String(tuners.indexOf(id)));
            actionDraftKeys.all = draft + '-all';
            actionDraftKeys.tuners = draft + '-tuners';
          }
          fields.push(action('saveLineup', tr('Save lineup'), tr('Save this lineup and add it to your Schedules Direct account if needed?')));
          sections.push({ id: 'lineups', title: tr('Lineup'), fields });
        }
        values.country = current?.value ?? 'choose';
        values.postal = '';
        options.unshift({ value: 'choose', label: tr('Choose a country') });
        const keep = region && current;
        /** @type {Field[]} */
        const fields = [];
        if (values.unavailable) fields.push({ id: 'unavailable', label: tr('Lineup'), kind: 'status-card' });
        if (search && !search.choices.length) fields.push({ id: 'empty', label: tr('No lineups found.'), kind: 'status-card' });
        fields.push({ id: 'country', kind: 'select', label: tr('Country'), options, required: true },
          { id: 'postal', kind: 'secret', label: keep ? tr('Postal code (blank to keep)') : tr('Postal code'), required: !keep },
          action('findLineups', tr('Find lineups'), tr('Find lineups for this country and postal code?')));
        sections.push({ id: 'region', title: tr('Find lineups'), fields });
        actionDraftKeys.country = page + (search?.choices.length ? '-region' : '-country');
      }
    }
    sections.push({ id: row ? 'credentials' : 'login', title: row ? tr('Change account') : label, fields: [
      { id: 'username', label: tr('Username'), kind: 'secret', required: true },
      { id: 'password', label: tr('Password'), kind: 'secret', required: true },
      action('verifyAccount', tr('Verify and save account'), tr('Verify these credentials and save them on your server?')),
    ] });
    if (revision !== grant || targets.get(page) !== target) throw Error('configuration-changed');
    pending = search;
    active = { page, grant, source, target, sections, tuners, search };
    return { schema: { version: 1, sections }, values, editableFields: [], actionDraftKeys, baselineSnapshot: { page, revision: grant } };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline) {
    const editor = active;
    if (!editor || editor.page !== baseline.page || editor.grant !== baseline.revision) throw Error('configuration-changed');
    const { page, source, target, sections, tuners, search } = editor;
    const section = sections.find(group => group.fields.some(field => field.kind === 'danger-action' && field.id === id));
    if (!section) throw Error('forbidden');
    const fields = section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, inputs));
    if (Object.keys(inputs).some(key => !fields.some(field => field.id === key))) throw Error('forbidden');
    if (fields.some(field => fieldValueIssue(field, inputs[field.id]))) throw Error('invalid-setting');
    const check = async () => {
      const current = await review(page);
      if (active !== editor || current.target !== target || current.source !== source) throw Error('configuration-changed');
      return current;
    };
    let { row, write, guides } = await check();
    if (id === 'retryCountries') {
      active = undefined;
      return { outcome: 'completed', message: tr('Reload countries') };
    }
    const login = id === 'verifyAccount';
    /** @type {Record<string, unknown>} */
    const body = row ? { ...row } : { Type: kind, EnableAllTuners: true };
    if (login) {
      if (!text(inputs.username) || !text(inputs.password)) throw Error('invalid-setting');
      body.Username = inputs.username.trim();
      body.Password = inputs.password;
    } else {
      if (!row) throw Error('configuration-changed');
      if (id === 'findLineups') {
        const { country } = inputs;
        const prior = search?.region ?? { country: row.Country, postal: row.ZipCode };
        const postal = inputs.postal || (country === prior.country && prior.postal);
        if (!text(country) || country === 'choose' || !text(postal)) throw Error('invalid-setting');
        const region = { country, postal: postal.trim() };
        const choices = await find(row, region);
        await check();
        active = undefined;
        pending = { page, source, region, choices };
        return { outcome: 'completed', message: choices.length ? tr('Choose a lineup') : tr('No lineups found.') };
      }
      const choice = search?.choices.find((_, index) => String(index) === inputs.lineup);
      if (id !== 'saveLineup' || !search || !choice) throw Error('invalid-setting');
      const current = await find(row, search.region);
      if (active !== editor) throw Error('configuration-changed');
      if (!current.some(item => item.id === choice.id && item.name === choice.name)) {
        pending = undefined;
        active = undefined;
        throw Error('configuration-changed');
      }
      body.ListingsId = choice.id;
      body.Country = search.region.country;
      body.ZipCode = search.region.postal;
      if (tuners.length) {
        body.EnableAllTuners = inputs.all;
        body.EnabledTuners = inputs.all ? [] : /** @type {string[]} */ (inputs.tuners).map(value => tuners[Number(value)]);
      }
      // Bind the write to a fresh revision after the external lookup.
      ({ write } = await check());
    }
    active = pending = undefined;
    // A lost response can hide a successful creation. Revoke the new-page
    // grant before the POST and restore it only after identifying the new row.
    if (!row) targets.delete(page);
    const flag = login ? 'ValidateLogin' : 'ValidateListings';
    let response;
    try {
      response = await write(base + '?' + flag + '=true', { method: 'POST', body: JSON.stringify(body), timeoutMs: 120000 });
    } catch (error) {
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (revision === editor.grant && (status === 400 || status === 401 || status === 403
        || error instanceof Error && error.message === 'configuration-changed')) {
        targets.set(page, target);
        if (login && (status === 400 || status === 401)) {
          active = editor;
          return { outcome: 'blocked', message: tr('Check the Schedules Direct username and password.') };
        }
      }
      throw error;
    }
    const reply = await response.json();
    if (!text(reply?.Id) || (row ? reply.Id !== row.Id : guides.some(item => item.Id === reply.Id))) throw Error('response');
    const saved = (await read()).sources.ListingProviders.find(item => item.Id === reply.Id);
    if (revision !== editor.grant || !saved || saved.Type.toLowerCase() !== 'schedulesdirect'
      || saved.Username !== body.Username || saved.Password !== body.Password
      || (row && JSON.stringify(saved.ChannelMappings) !== JSON.stringify(row.ChannelMappings))
      || (!login && ['Country', 'ZipCode', 'ListingsId', 'EnableAllTuners', 'EnabledTuners'].some(key =>
        JSON.stringify(saved[key]) !== JSON.stringify(body[key])))) throw Error('configuration-changed');
    targets.set(page, { id: saved.Id });
    return { outcome: 'completed', message: login ? tr('Account saved. Choose a lineup.') : tr('Source saved.') };
  }

  return { links, load, act };
}
