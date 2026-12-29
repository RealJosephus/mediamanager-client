// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';
import { validImagePreview } from '../plugin-sdk/src/image-data.ts';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{
 * link: import('../plugin-sdk/src/index.ts').UiSchemaOption,
 * load(tr: import('./media-browser-admin.mjs').Translate): Promise<State>,
 * act(id: string, inputs: Snapshot, baseline: Snapshot, tr: import('./media-browser-admin.mjs').Translate, consume: () => void): Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>
 * }} PackagePage */
/** @typedef {{ Name: string | null, Url: string, Enabled: boolean }} Repository */
/** @typedef {{ source: string, address: string | null, enabled: boolean }} UpdatePolicy */
/** @typedef {{ Id: string, Name: string, Version: string, Status: string, CanUninstall: boolean, selection?: string,
 * features?: readonly string[], updates?: UpdatePolicy, HasImage?: boolean }} Installed */
/** @typedef {{ value: unknown, parse(input: unknown, priorAccounts?: unknown): unknown }} PackageEditor */
/** @typedef {{
 * fields: import('./media-browser-admin.mjs').AdminField[],
 * editors: ReadonlyMap<string, PackageEditor>,
 * overrides?: readonly string[],
 * accounts?: import('./media-browser-user-choice.mjs').AccountChoices,
 * accepts(id: string, value: unknown): boolean,
 * }} PackageSettings */
/** @typedef {{
 * selection: string,
 * review: import('./media-browser-admin.mjs').ConfigurationReview,
 * settings?: PackageSettings,
 * }} PackageConfiguration */
/** @typedef {{
 * repositoriesPath: string,
 * catalog(load: (path: string) => Promise<any[]>): Promise<Package[]>,
 * installations(): Promise<Installed[]>,
 * describe(features: readonly string[], tr: import('./media-browser-admin.mjs').Translate): { label: string, value: string },
 * install(path: string, guid: string, version: string, consume: () => void, review: ReleaseReview, previous?: Installed, operation?: import('../plugin-sdk/src/index.ts').SourceAdminOperation): Promise<false | { name: string, version: string, enabled: boolean }>,
 * change(path: string, method: 'DELETE' | 'POST', selection: string, id: string, verb: string, policy?: UpdatePolicy): Promise<void>,
 * changeUpdates(id: string, selection: string, policy: UpdatePolicy): Promise<void>,
 * dashboard(id: string, selection: unknown, name?: string): Promise<Response>,
 * configuration(id: string, locale: string, expected?: unknown): Promise<PackageConfiguration>
 * }} PackageGuard */
/** @typedef {{ id: string, retained: boolean, name: string, owner: string, source: string }} ReleaseReview */
/** @typedef {{ version: string, channel?: string, repositoryName: string, repositoryUrl: string, checksum: string,
 * sourceUrl: string, changelog: string, targetAbi: string, review?: ReleaseReview }} Release */
/** @typedef {{ guid: string, name: string, owner: string, description: string, overview: string, premium?: boolean, versions: Release[], imageUrl?: string }} Package */
/** @typedef {{
 * installations(): Promise<Installed[]>,
 * packages(): Promise<Pick<Package, 'guid' | 'name' | 'owner'>[]>,
 * detail(id: string): Promise<Package>,
 * install(pkg: Package, release: Release, previous?: Installed): Promise<boolean>,
 * uninstall(plugin: Installed): Promise<boolean>
 * }} ChannelCatalog */

const numericVersion = /^\d+(?:\.\d+){1,3}$/;
const navigation = [
  { value: 'installed', label: 'Manage installed versions' },
  { value: 'packages', label: 'Install or update plugins' },
  { value: 'repositories', label: 'Plugin repositories' },
];
const statuses = new Map([
  ['Active', 'Active'], ['Disabled', 'Disabled'], ['Restart', 'Restart required'], ['NotSupported', 'Unsupported version'],
  ['Malfunctioned', 'Failed to load'], ['Superseded', 'Superseded'], ['Superceded', 'Superseded'], ['Deleted', 'Pending deletion'],
]);

/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

/** @param {unknown} value */
function text(value) { return typeof value === 'string' ? value.trim() : ''; }

/** @param {unknown} source */
function catalogImage(source) {
  if (!validImagePreview(source)) return;
  if (source.startsWith('data:image/')) return source;
  if (/[?#\r\n\t]/.test(source)) return;
  return new URL(source).href;
}

// Keep signed addresses on the connection. A repository supplied by another
// client may also contain credentials in its authority.
/** @param {unknown} value */
function displayAddress(value) {
  const raw = text(value);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['https:', 'http:', 'file:', 'mediamanager:'].includes(url.protocol)) return '…';
    const privateParts = url.search || url.hash || url.username || url.password;
    return url.protocol + '//' + url.host + url.pathname + (privateParts ? '…' : '');
  } catch { return '…'; }
}

/** @param {string} page @param {string} title @param {NonNullable<State['pages']>} pages @returns {State} */
function menu(page, title, pages) {
  return { schema: { version: 1, sections: [{ id: page, title, ...(page === 'plugins' && { titleKey: 'server:plugins' }), fields: pages.length ? [] : [
    { id: 'empty', kind: 'status-card', label: title, statusKey: 'server:noEntries' },
  ] }] }, pages, values: pages.length ? {} : { empty: 'No entries available.' }, baselineSnapshot: { page } };
}

/** @param {Installed} plugin */
function operations(plugin) {
  const change = plugin.Status === 'Disabled' ? ['Enable'] : ['Active', 'Malfunctioned'].includes(plugin.Status) ? ['Disable'] : [];
  return plugin.CanUninstall === true && plugin.Status !== 'Deleted' ? [...change, 'Uninstall'] : change;
}

/**
 * Repository and archive addresses are data for the server. All authenticated requests stay on the original connection.
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ localRepositories?: boolean, bundledRepository?: string, pinRepository?: boolean, local?: PackagePage, guard?: PackageGuard, channels?: ChannelCatalog }} [options]
 * @param {import('./media-browser-admin.mjs').ReviewConfiguration} [reviewConfiguration]
 * @param {string} [root]
 */
export function packageAdmin(tr, request, { localRepositories = false, bundledRepository, pinRepository = false, local, guard, channels } = {}, reviewConfiguration, root) {
  /** @param {Installed} row */
  function installedImage(row) {
    if (channels || !root || row.HasImage !== true || !adminGuid.test(row.Id) || !numericVersion.test(row.Version)) return;
    // The versioned image is anonymous. Never pass session headers or
    // credentials from the server address to the preview renderer.
    const base = new URL(root);
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    return catalogImage(new URL('Plugins/' + row.Id + '/' + row.Version + '/Image', base).href);
  }

  /** @param {Snapshot} baseline @param {string} field */
  async function readImage(baseline, field) {
    if (baseline.page === 'installed' && /^icon:(0|[1-9]\d*)$/.test(field) && Array.isArray(baseline.rows)) {
      const row = baseline.rows[Number(field.slice(5))];
      const url = row && installedImage(row);
      if (url) return url;
    } else if (typeof baseline.page === 'string' && baseline.page.startsWith('package:') && field === 'icon') {
      const url = catalogImage(/** @type {Package | undefined} */ (baseline.pkg)?.imageUrl);
      if (url) return url;
    }
    throw new Error('forbidden');
  }
  /** @param {string} path @param {AbortSignal} [signal] @returns {Promise<any[]>} */
  async function list(path, signal) {
    const rows = await (await request(path, { timeoutMs: 120_000,
      ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) }) })).json();
    if (!Array.isArray(rows)) throw new Error('response');
    return rows;
  }

  /** @returns {Promise<Installed[]>} */
  async function plugins() {
    if (channels) return channels.installations();
    const rows = await list('Plugins');
    if (rows.some(row => !text(row?.Name) || typeof row.Id !== 'string' || !adminGuid.test(row.Id))) throw new Error('response');
    return rows;
  }

  // Jellyfin keeps superseded versions alongside the one loaded in the current process.
  // Compare only that plugin's versions, in a stable order, without depending on list indices.
  /** @param {string} guid */
  async function versions(guid) {
    const seen = new Set();
    return (await plugins()).filter(row => key(row.Id) === key(guid)).map(row => {
      if (!numericVersion.test(row.Version) || !text(row.Status) || seen.has(row.Version)) throw new Error('response');
      seen.add(row.Version);
      return { Id: key(row.Id), Name: row.Name, Version: row.Version, Status: row.Status, CanUninstall: row.CanUninstall === true };
    }).sort((a, b) => a.Version < b.Version ? -1 : a.Version > b.Version ? 1 : 0);
  }

  /** @param {Installed} plugin */
  const actions = plugin => {
    const verbs = operations(plugin);
    if (channels) return verbs.filter(verb => verb === 'Uninstall');
    if (guard && plugin.updates && plugin.Status !== 'Deleted') {
      if (plugin.updates.enabled) verbs.push('StopUpdates');
      else if (plugin.updates.address) verbs.push('AllowUpdates');
    }
    return verbs;
  };

  /** @returns {Promise<State>} */
  async function installed() {
    const rows = await (guard ? guard.installations() : plugins());
    if (!rows.length) return menu('installed', tr('Installed plugins'), []);
    const identities = new Set();
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Section[]} */
    const sections = rows.map((row, i) => {
      if (!numericVersion.test(row.Version) || !text(row.Status)) throw new Error('response');
      const identity = 'installed:' + key(row.Id) + ':' + row.Version;
      if (identities.has(identity)) throw new Error('response');
      identities.add(identity);
      const title = row.Name + ' ' + row.Version;
      const id = 'status:' + i;
      const status = statuses.get(row.Status);
      values[id] = status ? tr(status) : row.Status === 'Installed' ? tr('Installed') : row.Status;
      const details = guard && row.features && guard.describe(row.features, tr);
      const features = 'features:' + i;
      if (details) values[features] = details.value;
      const updates = guard && row.updates;
      const policy = 'updates:' + i;
      const location = displayAddress(updates?.address);
      if (updates) values[policy] = [updates.enabled ? tr('Enabled') : tr('Disabled'),
        location || tr('The update repository is unavailable.'),
        updates.enabled && row.Status === 'Disabled' && tr('Updates pause while the plugin is disabled.')].filter(Boolean).join('\n');
      return { id: identity, title, fields: [
        ...(installedImage(row) ? [{ id: 'icon:' + i, kind: /** @type {const} */ ('image-preview'), label: title }] : []),
        { id, kind: 'status-card', label: tr('Status') },
        ...(details ? [{ id: features, kind: /** @type {const} */ ('status-card'), label: details.label }] : []),
        ...(updates ? [{ id: policy, kind: /** @type {const} */ ('status-card'), label: tr('Automatic updates') }] : []),
        ...actions(row).map(verb => {
          if (verb === 'AllowUpdates') return action('plugin:' + verb + ':' + i, tr('Enable automatic updates'),
            tr('Allow {name} to install future releases from {url} without asking again? They will run on your server.', { name: title, url: location }));
          if (verb === 'StopUpdates') return action('plugin:' + verb + ':' + i, tr('Disable automatic updates'),
            tr('Stop automatic updates for {name}?', { name: title }));
          const confirm = tr(verb + ' {name}?', { name: title });
          return action('plugin:' + verb + ':' + i, tr(verb), details && row.features?.length
            ? [confirm, details.label + ' · ' + details.value].join('\n') : confirm);
        }),
      ] };
    });
    return { schema: { version: 1, sections }, values, baselineSnapshot: { page: 'installed', rows } };
  }

  /** @param {AbortSignal} [signal] @returns {Promise<Package[]>} */
  async function packages(signal) {
    const rows = guard ? await guard.catalog(path => list(path, signal)) : await list('Packages', signal);
    const seen = new Set();
    for (const row of rows) {
      if (!text(row?.name) || typeof row.guid !== 'string' || !adminGuid.test(row.guid) || !Array.isArray(row.versions)
        || seen.has(key(row.guid))) throw new Error('response');
      seen.add(key(row.guid));
    }
    return rows.filter(row => row.versions.length);
  }

  /** @param {Package} pkg @param {Release} release */
  function selectable(pkg, release) {
    if (pinRepository && !/^[a-f0-9]{64}$/.test(release?.checksum)) return false;
    const name = guard ? release?.review?.name : pkg.name;
    if (!name || !numericVersion.test(release?.version) || !text(release.repositoryUrl) || /[/\\]/.test(name)
      || name === '.' || name === '..' || /^0+$/.test(key(pkg.guid))) return false;
    // Some servers filter the merged package by repository, then choose the first matching version.
    return pkg.versions.filter(other => other?.version === release.version && (!channels || other.channel === release.channel)
      && (!pinRepository || other.repositoryUrl === release.repositoryUrl)).length === 1;
  }

  /** @param {string} page @returns {Promise<State>} */
  async function catalog(page) {
    if (page === 'packages') {
      const rows = await (channels ? channels.packages() : packages());
      return menu(page, tr('Plugin catalog'), rows.map(row => ({
        value: 'package:' + row.guid, label: row.name + (text(row.owner) ? ' · ' + row.owner : ''),
      })));
    }
    const pkg = channels ? await channels.detail(page.slice('package:'.length))
      : (await packages()).find(row => 'package:' + row.guid === page);
    if (!pkg) throw new Error('configuration-changed');
    const source = guard ?? channels;
    const previous = source && (await source.installations()).find(row => key(row.Id) === key(pkg.guid));
    const installedVersions = source ? undefined : await versions(pkg.guid);
    const current = previous ? [previous] : installedVersions ?? [];
    /** @type {Record<string, unknown>} */
    const values = { description: text(pkg.description) || text(pkg.overview) || pkg.name };
    /** @type {Section[]} */
    const sections = [{ id: 'overview', title: pkg.name, fields: [
      ...(catalogImage(pkg.imageUrl) ? [{ id: 'icon', kind: /** @type {const} */ ('image-preview'), label: pkg.name }] : []),
      { id: 'description', kind: 'status-card', label: text(pkg.owner) || tr('Description') },
      ...(current.length ? [{ id: 'installed', kind: /** @type {const} */ ('status-card'), label: tr('Installed version') }] : []),
    ] }];
    if (current.length) values.installed = current.map(row => {
      const status = statuses.get(row.Status);
      return [row.Name, row.Version, status ? tr(status) : row.Status !== 'Installed' && row.Status].filter(Boolean).join(' · ');
    }).join('\n');
    for (const [i, release] of pkg.versions.entries()) {
      if (!release || !text(release.version)) throw new Error('response');
      const id = 'release:' + i;
      const version = [release.version, channels && release.channel].filter(Boolean).join(' · ');
      const review = guard && release.review;
      if (review?.retained && current.length) throw Error('configuration-changed');
      const title = (review?.name ?? pkg.name) + ' ' + version;
      const attribution = [review?.id, review?.owner].filter(Boolean).join(' · ');
      const policy = review && tr('Automatic updates') + ' · ' +
        tr(previous?.updates?.source === review.source && previous.updates.enabled ? 'Enabled' : 'Disabled');
      const reuse = review?.retained && [tr('Reinstalling will reuse the saved data and settings.'),
        tr('Status after installation') + ' · ' + tr('Disabled')].join('\n');
      const available = selectable(pkg, release);
      const location = displayAddress(release.repositoryUrl);
      values[id] = [channels && pkg.premium && tr('Premium plugin'), attribution, location, text(release.targetAbi) && 'ABI ' + release.targetAbi,
        displayAddress(release.sourceUrl), text(release.checksum), text(release.changelog), reuse, policy,
        !available && tr('This version cannot be selected uniquely. Check the enabled repositories.')].filter(Boolean).join('\n');
      sections.push({ id, title, fields: [
        { id, kind: 'status-card', label: channels ? tr('Plugin catalog') :
          release.repositoryName === release.repositoryUrl ? location : text(release.repositoryName) || tr('Repository') },
        ...(available ? [{ ...action('install:' + i, tr('Install {version}', { version }),
          [current.length ? tr('Update {name} from {url}? Only install trusted plugins. They run on your server.', { name: title, url: location })
            : tr('Install {name} from {url}? Only install trusted plugins. They run on your server.', { name: title, url: location }),
          attribution, reuse, policy].filter(Boolean).join('\n')),
          ...(guard && { cancellable: true }) }] : []),
      ] });
    }
    return { schema: { version: 1, sections }, values, baselineSnapshot: { page, pkg, previous, installedVersions } };
  }

  /** @param {import('./media-browser-admin.mjs').ConfigurationReview} [review] @returns {Promise<Repository[]>} */
  async function repositories(review) {
    const rows = review ? review.document : await list(guard?.repositoriesPath ?? 'Repositories');
    if (!Array.isArray(rows) || rows.some(row => !text(row?.Url) || typeof row.Enabled !== 'boolean'
      || (row.Name != null && typeof row.Name !== 'string'))) throw new Error('response');
    return rows;
  }

  /** @param {unknown} input @param {Repository[]} rows @param {number} [editing] */
  function manifestAddress(input, rows, editing) {
    const address = text(input);
    let url;
    try { url = new URL(address); } catch { throw new Error('invalid-setting'); }
    const local = localRepositories && url.protocol === 'file:' && !url.host && !url.pathname.startsWith('//') && !url.search;
    if (url.username || url.password || url.hash || /[\r\n\t]/.test(address)
      || (!local && !['http:', 'https:'].includes(url.protocol))
      || rows.some((row, i) => i !== editing && row.Url === address)) throw new Error('invalid-setting');
    return address;
  }

  // Only an unambiguous manifest can carry edits across a reorder. Keep the
  // complete URLs inside this connection, including any query credentials.
  /** @type {Map<string, string>} */
  let repositoryKeys = new Map();
  let repositorySerial = 0;
  let orderRevision = 0;
  /** @returns {Promise<State>} */
  async function sources() {
    const rows = await repositories();
    const previous = [...repositoryKeys.keys()];
    if (previous.length !== rows.length || rows.some((row, i) => row.Url !== previous[i])) orderRevision++;
    const seen = new Set(), duplicates = new Set();
    for (const { Url } of rows) {
      if (seen.has(Url)) duplicates.add(Url);
      seen.add(Url);
    }
    /** @type {Map<string, string>} */
    const next = new Map();
    /** @type {Record<string, string>} */
    const actionDraftKeys = { newName: 'add:name', newEnabled: 'add:enabled' };
    /** @type {Record<string, unknown>} */
    const values = { newName: '', newUrl: '', newEnabled: true };
    // A name can follow its manifest through a reorder. A position only
    // makes sense in the exact ordered list the administrator saw.
    /** @param {string} id @param {string} key @param {number} position @param {number} size
     * @returns {import('../plugin-sdk/src/index.ts').UiSchemaField[]} */
    function ordering(id, key, position, size) {
      if (size < 2) return [];
      actionDraftKeys[id] = key + ':position:' + orderRevision;
      values[id] = position;
      return [{ id, kind: 'number', label: tr('Position in repository list'), required: true,
        min: 1, max: size, step: 1,
        description: tr('Choose a position from 1 to {count}. Other repositories keep their relative order.', { count: tr.number(size) }) }];
    }
    /** @type {Section[]} */
    const sections = rows.map((row, i) => {
      const unique = !duplicates.has(row.Url);
      const key = (unique ? repositoryKeys.get(row.Url) : undefined) ?? 'repository-' + ++repositorySerial;
      if (unique) next.set(row.Url, key);
      actionDraftKeys['name:' + i] = key + ':name';
      actionDraftKeys['enabled:' + i] = key + ':enabled';
      const location = displayAddress(row.Url);
      const name = row.Name === row.Url ? '' : row.Name ?? '';
      const title = (rows.length > 1 ? tr.number(i + 1) + ' · ' : '') + (text(name) || location);
      values['url:' + i] = location;
      values['name:' + i] = name;
      values['enabled:' + i] = row.Enabled;
      const replaceable = row.Url !== bundledRepository;
      if (replaceable) values['replacement:' + i] = '';
      return { id: 'repository:' + i, title, fields: [
        { id: 'url:' + i, kind: 'status-card', label: tr('Manifest URL') },
        { id: 'name:' + i, kind: 'text', label: tr('Repository name') },
        ...(replaceable ? [{ id: 'replacement:' + i, kind: /** @type {const} */ ('secret'), label: tr('New manifest URL'),
          description: tr('Leave blank to keep the stored value.') + ' ' + tr('Only change this address if you trust the new repository. Check automatic updates after saving.') }] : []),
        { id: 'enabled:' + i, kind: 'switch', label: tr('Enabled') },
        ...ordering('position:' + i, key, i + 1, rows.length),
        action('repository:update:' + i, tr('Update repository'), tr('Update {url}?', { url: location })),
        ...(row.Url === bundledRepository && unique ? []
          : [action('repository:remove:' + i, tr('Remove repository'), tr('Remove {name} from this server?', { name: location }))]),
      ] };
    });
    sections.push({ id: 'add', title: tr('Add repository'), fields: [
      { id: 'newName', kind: 'text', label: tr('Repository name'), required: true },
      { id: 'newUrl', kind: 'secret', label: tr('Manifest URL'), required: true,
        description: localRepositories ? tr('HTTP or HTTPS manifest, or a file URL for a directory on the server.') : tr('HTTP or HTTPS manifest.') },
      { id: 'newEnabled', kind: 'switch', label: tr('Enabled') },
      ...ordering('newPosition', 'add', rows.length + 1, rows.length + 1),
      action('repository:add', tr('Add repository'), tr('Add this plugin repository to the server? Use only trusted sources.')),
    ] });
    repositoryKeys = next;
    return { schema: { version: 1, sections }, values, actionDraftKeys, baselineSnapshot: { page: 'repositories', rows } };
  }

  /** @param {string} page @returns {Promise<State>} */
  async function load(page) {
    if (page === 'plugins') {
      if (channels) return menu(page, 'Server plugins', navigation.filter(item => item.value !== 'repositories')
        .map(item => ({ ...item, label: tr(item.label) })));
      /** @type {Map<string, {value: string, label: string}>} */
      const entries = new Map();
      for (const row of await plugins()) {
        entries.set(key(row.Id), { value: 'plugin:' + row.Id, label: row.Name });
      }
      return menu(page, 'Server plugins', [...navigation.map(item => ({ ...item, label: tr(item.label) })),
        ...(local ? [{ ...local.link, label: tr(local.link.label) }] : []), ...entries.values()]);
    }
    if (page === local?.link.value) return local.load(tr);
    if (page === 'installed') return installed();
    if (!channels && page === 'repositories') return sources();
    if (page === 'packages' || page.startsWith('package:')) return catalog(page);
    throw new Error('forbidden');
  }

  /** @param {string} verb @param {number} i @param {Snapshot} baseline @param {() => void} consume */
  async function manage(verb, i, baseline, consume) {
    const original = Array.isArray(baseline.rows) && baseline.rows[i];
    if (baseline.page !== 'installed' || !original || !actions(original).includes(verb)) throw new Error('forbidden');
    const rows = await (guard ? guard.installations() : plugins());
    const matches = rows.filter(row => key(row.Id) === key(original.Id) && row.Version === original.Version);
    const [row] = matches;
    if (matches.length !== 1 || !row || !numericVersion.test(row.Version) || row.Status !== original.Status
      || row.Name !== original.Name || !actions(row).includes(verb)) throw new Error('configuration-changed');
    if (channels) {
      consume();
      return channels.uninstall(row);
    }
    const path = 'Plugins/' + row.Id + '/' + row.Version + (verb === 'Uninstall' ? '' : '/' + verb);
    const method = verb === 'Uninstall' ? 'DELETE' : 'POST';
    if (guard) {
      if (!row.selection || row.selection !== original.selection ||
          JSON.stringify(row.features) !== JSON.stringify(original.features) ||
          JSON.stringify(row.updates) !== JSON.stringify(original.updates)) throw new Error('configuration-changed');
      if (verb === 'AllowUpdates' || verb === 'StopUpdates') {
        if (!row.updates) throw new Error('forbidden');
        consume();
        return guard.changeUpdates(row.Id, row.selection, row.updates);
      }
      consume();
      await guard.change(path, method, row.selection, row.Id, verb, row.updates);
    } else {
      consume();
      await request(path, { method });
      const saved = (await versions(row.Id)).find(entry => entry.Version === row.Version);
      if (!saved && verb === 'Uninstall') return;
      const target = verb === 'Uninstall' ? 'Deleted' : verb === 'Enable' ? 'Active' : 'Disabled';
      if (!saved || saved.Name !== row.Name || saved.Status !== target && saved.Status !== 'Restart') {
        throw new Error('configuration-changed');
      }
      if (saved.Status === row.Status) return false;
    }
  }

  /** @param {number} i @param {Snapshot} baseline @param {() => void} consume @param {import('../plugin-sdk/src/index.ts').SourceAdminOperation} [operation] */
  async function install(i, baseline, consume, operation) {
    const original = /** @type {Package | undefined} */ (baseline.pkg);
    const selected = original?.versions?.[i];
    if (!original || !selected || baseline.page !== 'package:' + original.guid || !selectable(original, selected)) throw new Error('forbidden');
    if (operation?.signal.aborted) return false;
    if (channels) {
      const pkg = await channels.detail(original.guid);
      const release = pkg.versions.find(row => row.version === selected.version && row.channel === selected.channel);
      if (pkg.guid !== original.guid || pkg.name !== original.name || pkg.owner !== original.owner || pkg.premium !== original.premium
        || !release || !selectable(pkg, release) || JSON.stringify(release) !== JSON.stringify(selected))
        throw new Error('configuration-changed');
      const previous = (await channels.installations()).find(row => key(row.Id) === key(pkg.guid));
      if (JSON.stringify(previous) !== JSON.stringify(baseline.previous)) throw new Error('configuration-changed');
      if (operation?.signal.aborted) return false;
      consume();
      return await channels.install(pkg, release, previous) ? true : undefined;
    }
    const rows = await packages(operation?.signal).catch(error => {
      if (operation?.signal.aborted) return [];
      throw error;
    });
    if (operation?.signal.aborted) return false;
    const pkg = rows.find(row => row.guid === original.guid);
    const release = pkg?.versions.find(row => row?.version === selected.version && row.repositoryUrl === selected.repositoryUrl);
    if (!pkg || !release || !selectable(pkg, release)
      || (guard ? JSON.stringify(release.review) !== JSON.stringify(selected.review) : pkg.name !== original.name || pkg.owner !== original.owner)
      || release.sourceUrl !== selected.sourceUrl || release.checksum !== selected.checksum || release.targetAbi !== selected.targetAbi
      || release.repositoryName !== selected.repositoryName) throw new Error('configuration-changed');
    const query = new URLSearchParams({ assemblyGuid: pkg.guid, version: release.version, repositoryUrl: release.repositoryUrl });
    if (pinRepository) query.set('checksum', release.checksum);
    try {
      const path = 'Packages/Installed/' + encodeURIComponent(guard && release.review ? release.review.name : pkg.name) + '?' + query;
      if (guard) {
        if (!release.review) throw Error('response');
        return await guard.install(path, pkg.guid, release.version, consume, release.review,
          /** @type {Installed | undefined} */ (baseline.previous), operation);
      }
      const current = await versions(pkg.guid);
      if (operation?.signal.aborted) return false;
      if (JSON.stringify(current) !== JSON.stringify(baseline.installedVersions)) throw new Error('configuration-changed');
      consume();
      await request(path, { method: 'POST', timeoutMs: 15 * 60_000 });
      const saved = (await versions(pkg.guid)).find(row => row.Version === release.version);
      if (!saved || !['Active', 'Disabled', 'Restart', 'Superseded', 'Superceded'].includes(saved.Status)) throw new Error('configuration-changed');
      if (current.some(row => row.Version === saved.Version && row.Status === saved.Status)) return undefined;
      return true;
    } catch (error) {
      if (pinRepository && /** @type {{status?: number}} */ (error)?.status === 409) throw new Error('configuration-changed');
      throw error;
    }
  }

  /** @param {string} verb @param {number} i @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} consume */
  async function editRepositories(verb, i, inputs, baseline, consume) {
    if (baseline.page !== 'repositories' || !Array.isArray(baseline.rows)) throw new Error('forbidden');
    const path = guard?.repositoriesPath ?? 'Repositories';
    const review = await reviewConfiguration?.(path);
    const rows = await repositories(review);
    if (JSON.stringify(rows) !== JSON.stringify(baseline.rows)) throw new Error('configuration-changed');
    /** @param {unknown} position @param {number} size @param {number} fallback */
    function destination(position, size, fallback) {
      if (position === undefined) return fallback;
      if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 1 || position > size)
        throw new Error('invalid-setting');
      return position - 1;
    }
    if (verb === 'add') {
      const Name = text(inputs.newName), Url = manifestAddress(inputs.newUrl, rows), Enabled = inputs.newEnabled;
      if (!Name || typeof Enabled !== 'boolean') throw new Error('invalid-setting');
      rows.splice(destination(inputs.newPosition, rows.length + 1, rows.length), 0, { Name, Url, Enabled });
    } else {
      const row = rows[i];
      if (!row) throw new Error('forbidden');
      if (verb === 'remove') {
        if (row.Url === bundledRepository && !rows.some((entry, j) => j !== i && entry.Url === bundledRepository))
          throw new Error('forbidden');
        rows.splice(i, 1);
      } else {
        const target = destination(inputs['position:' + i], rows.length, i);
        const name = inputs['name:' + i], enabled = inputs['enabled:' + i];
        if (typeof name !== 'string' || typeof enabled !== 'boolean') throw new Error('invalid-setting');
        const replacement = inputs['replacement:' + i];
        if (replacement !== undefined && typeof replacement !== 'string') throw new Error('invalid-setting');
        if (replacement) {
          if (row.Url === bundledRepository) throw new Error('forbidden');
          row.Url = manifestAddress(replacement, rows, i);
        }
        // A legacy name can be the signed address itself. Do not copy it to
        // the new repository, even when only the query string changed.
        if (row.Name !== row.Url || name.trim()) row.Name = name.trim() || null;
        row.Enabled = enabled;
        if (target !== i) {
          rows.splice(i, 1);
          rows.splice(target, 0, row);
        }
      }
    }
    consume();
    if (review) await review.commit(rows);
    else await request(path, { method: 'POST', body: JSON.stringify(rows) });
    // Both endpoints replace the entire list. Compare the private addresses
    // in order, even when two rows have the same redacted display address.
    const saved = await repositories().catch(() => undefined);
    if (!saved || saved.length !== rows.length) return false;
    return rows.every((row, i) => {
      const other = saved[i];
      return other && row.Url === other.Url && row.Enabled === other.Enabled && (row.Name ?? null) === (other.Name ?? null);
    });
  }

  /** @returns {import('../plugin-sdk/src/index.ts').SourceAdminActionResult} */
  function unverified() {
    return { outcome: 'blocked', refresh: true,
      message: tr('The plugin change could not be verified. Check installed versions and restart requirements before retrying.') };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @param {() => void} consume
   * @param {import('../plugin-sdk/src/index.ts').SourceAdminOperation} [operation]
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline, consume, operation) {
    if (local && baseline.page === local.link.value) return local.act(id, inputs, baseline, tr, consume);
    const [, verb = '', index] = id.split(':');
    if (/^plugin:(Enable|Disable|Uninstall|AllowUpdates|StopUpdates):\d+$/.test(id)) {
      if (await manage(verb, Number(index), baseline, consume) === false) return unverified();
    } else if (/^install:\d+$/.test(id)) {
      const result = await install(Number(verb), baseline, consume, operation);
      if (result === undefined) return unverified();
      if (!result) return { outcome: 'blocked', message: tr('Installation cancelled.'), refresh: true };
      if (typeof result === 'object') return { outcome: 'completed',
        message: result.name + ' ' + result.version + ' · ' + (result.enabled ? tr('Enabled') : tr('Disabled')) };
    } else if (id === 'repository:add' || /^repository:(update|remove):\d+$/.test(id)) {
      if (!await editRepositories(verb, Number(index), inputs, baseline, consume)) return {
        outcome: 'blocked', refresh: true, message: tr('Could not verify the saved repositories. Check the list before trying again.'),
      };
      return { outcome: 'completed', message: tr('Plugin repositories updated.') };
    } else throw new Error('forbidden');
    return { outcome: 'completed', message: tr('Plugin change accepted. Check the installed versions for restart requirements.') };
  }

  return { load, act, readImage, owns: (/** @type {string} */ page) =>
    page === 'plugins' || page === local?.link.value || page.startsWith('package:') || navigation.some(entry => entry.value === page) };
}
