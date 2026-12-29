// @ts-check
import { action, adminGuid } from '../media-browser-controls.mjs';
import { configurationEditor } from './configuration-admin.mjs';
import { packageSettings } from './node-settings.mjs';
import { record } from '../media-browser-values.mjs';

/** @typedef {{id: string, version: string, digest: string}} Package */
/** @typedef {import('../media-browser-packages.mjs').UpdatePolicy} UpdatePolicy */
/** @typedef {Package & {name: string, guid: string, enabled: boolean, updates?: UpdatePolicy}} Installed */
/** @typedef {Installed & {packageName: string, compatible: boolean, owner: string, targetAbi: string,
 * sameOwner: boolean, retained: boolean, installedDigest: string | null}} Candidate */
/** @typedef {{path: string, candidate: Candidate, previous?: Installed}} Review */

const extensionLabels = new Map([
  ['authentication', 'Authentication provider'], ['passwordReset', 'Password recovery'],
  ['configurationPage', 'Configuration page'], ['context', 'Metadata context'],
  ['similar', 'Related items'], ['search', 'Library search'], ['metadata', 'Metadata provider'],
  ['recordingNfo', 'Recording metadata'], ['itemResolver', 'Library item recognition'],
  ['localImage', 'Local image discovery'],
  ['intro', 'Playback introductions'], ['mediaSegment', 'Media segments'], ['playbackObserver', 'Playback activity'],
  ['libraryObserver', 'Library changes'], ['route', 'Server routes'],
  ['storage', 'Storage adapter'], ['subtitle', 'Subtitle provider'], ['lyric', 'Lyrics provider'],
  ['task', 'Scheduled task'], ['listings', 'Program guide'], ['tuner', 'TV tuner'], ['channel', 'Media channel'],
]);

/** @param {unknown} entries */
function extensions(entries) {
  if (!Array.isArray(entries) || entries.some(value => typeof value !== 'string' || !/^[a-z][A-Za-z0-9]{0,63}$/.test(value))) {
    throw new Error('response');
  }
  return /** @type {string[]} */ (entries.slice().sort());
}

/** @param {unknown} id */
function validId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id);
}

/** @param {Package} pkg */
function validPackage(pkg) {
  return validId(pkg?.id)
    && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pkg.version)
    && typeof pkg.digest === 'string' && /^[a-f0-9]{64}$/.test(pkg.digest);
}

/** @typedef {Pick<Installed, 'guid' | 'digest' | 'enabled'>} Selection */
/** @param {Selection | undefined} expected @param {Selection | undefined} actual */
function matches(expected, actual) {
  return expected?.guid === actual?.guid && expected?.digest === actual?.digest && expected?.enabled === actual?.enabled;
}

/** @param {UpdatePolicy | undefined} expected @param {UpdatePolicy | undefined} current */
function samePolicy(expected, current) {
  return expected?.source === current?.source && expected?.enabled === current?.enabled;
}

/** @param {Installed | undefined} expected @param {Installed | undefined} actual */
function sameInstallation(expected, actual) {
  return matches(expected, actual) && samePolicy(expected?.updates, actual?.updates);
}

/** @param {UpdatePolicy | undefined} policy */
function policyQuery(policy) {
  return policy ? 'installedSource=' + policy.source + '&installedAutoUpdate=' + policy.enabled : 'installedSource=none';
}

/** @param {Installed & {status: string, features: string[]}} row @param {Package & {guid: string, enabled: boolean}} expected */
function verified(row, expected) {
  return row.id === expected.id && row.version === expected.version && matches(row, expected)
    && (row.enabled ? row.status === 'Active' : row.status === 'Disabled' && row.features.length === 0);
}

/** @param {Installed} item @param {import('../media-browser-admin.mjs').Translate} tr */
function describe(item, tr) {
  return item.name + ' ' + item.version + ' (' + item.id + ') · ' + (item.enabled ? tr('Enabled') : tr('Disabled'));
}

/** @param {unknown} value @returns {import('../media-browser-packages.mjs').UpdatePolicy | undefined} */
function updatePolicy(value) {
  if (value === undefined) return;
  if (!record(value) || typeof value.source !== 'string' || !/^[a-f0-9]{64}$/.test(value.source)
    || typeof value.enabled !== 'boolean' || value.address != null && typeof value.address !== 'string') throw Error('response');
  if (typeof value.address === 'string') {
    let url;
    try { url = new URL(value.address); } catch { throw Error('response'); }
    if (url.username || url.password || url.search || url.hash ||
      !['https:', 'file:'].includes(url.protocol) && value.address !== 'mediamanager://plugins/bundled') throw Error('response');
  }
  return { source: value.source, address: value.address ?? null, enabled: value.enabled };
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request */
async function installedPackages(request) {
  const rows = await (await request('Plugins?includeNodeDetails=true')).json();
  if (!Array.isArray(rows)) throw new Error('response');
  const slugs = new Set(), guids = new Set();
  return rows.map(row => {
    const pkg = row?.NodePackage;
    if (!pkg) throw new Error('unsupported');
    if (!validPackage(pkg) || typeof pkg.enabled !== 'boolean' || typeof row.Id !== 'string' || !adminGuid.test(row.Id)
      || typeof row.Name !== 'string' || !row.Name.trim() || slugs.has(pkg.id)) throw new Error('response');
    const key = row.Id.replaceAll('-', '').toLowerCase();
    if (guids.has(key)) throw new Error('response');
    slugs.add(pkg.id);
    guids.add(key);
    return { id: pkg.id, version: pkg.version, digest: pkg.digest, enabled: pkg.enabled, name: row.Name, guid: row.Id,
      versionNumber: row.Version, status: row.Status, uninstallable: row.CanUninstall === true, settings: pkg.settings,
      overrides: /** @type {unknown} */ (pkg.overriddenSettings), hasImage: row.HasImage === true,
      features: extensions(pkg.extensions), updates: updatePolicy(pkg.updates) };
  });
}

/** @param {unknown} digest @param {unknown} enabled */
function selection(digest, enabled) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || typeof enabled !== 'boolean') throw new Error('response');
  return new URLSearchParams({ installedDigest: digest, enabled: String(enabled) }).toString();
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-packages.mjs').PackageGuard} */
export function packageGuard(request) {
  /** @param {string} id */
  async function lookup(id) {
    const guid = id.replaceAll('-', '').toLowerCase();
    return (await installedPackages(request)).find(item => item.guid.replaceAll('-', '').toLowerCase() === guid);
  }
  /** @param {string} id */
  async function installed(id) {
    const row = await lookup(id);
    if (!row) throw new Error('configuration-changed');
    return row;
  }
  /** @param {string} path @param {'DELETE' | 'POST'} method @param {Record<string, unknown>} [values] */
  async function write(path, method, values) {
    try { await request(path, { method, ...(values && { body: JSON.stringify(values) }), timeoutMs: 120_000 }); }
    catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 409) throw new Error('configuration-changed');
      throw error;
    }
  }
  return {
    repositoriesPath: 'Repositories?includeNodeDetails=true',
    async catalog(load) {
      const rows = await load('Packages?includeNodeDetails=true');
      const seen = new Set();
      return rows.map(row => {
        const info = row?.NodePackage;
        if (!validId(info?.id) || typeof info.retained !== 'boolean' || seen.has(info.id)
          || !Array.isArray(row.versions)) throw Error('response');
        seen.add(info.id);
        const versions = [];
        let sameName = true, sameOwner = true;
        for (const release of row.versions) {
          if (typeof release?.name !== 'string' || !release.name.trim() || typeof release.owner !== 'string'
            || typeof release.source !== 'string' || !/^[a-f0-9]{64}$/.test(release.source)) throw Error('response');
          sameName &&= release.name === row.name;
          sameOwner &&= release.owner === row.owner;
          versions.push({ ...release, review: { id: info.id, retained: info.retained, name: release.name, owner: release.owner,
            source: release.source } });
        }
        // The merged description belongs to one catalog only.
        return { ...row, versions, ...(!sameName && { name: info.id }), ...(!sameOwner && { owner: '' }),
          ...(!sameName || !sameOwner ? { description: '', overview: '', imageUrl: undefined } : {}) };
      });
    },
    async installations() {
      return (await installedPackages(request)).map(row => ({
        Id: row.guid, Name: row.name, Version: row.versionNumber, Status: row.status, CanUninstall: row.uninstallable,
        selection: selection(row.digest, row.enabled), features: row.features, updates: row.updates, HasImage: row.hasImage,
      }));
    },
    describe(features, tr) {
      /** @type {Map<string, number>} */
      const counts = new Map();
      for (const kind of features) counts.set(kind, (counts.get(kind) ?? 0) + 1);
      const names = Array.from(counts, ([kind, count]) => {
        const key = extensionLabels.get(kind);
        const label = key ? tr(key) : kind;
        return count > 1 ? label + ' × ' + tr.number(count) : label;
      });
      return { label: tr('Active extensions'), value: names.length ? tr.list(names) : tr('No active extensions') };
    },
    async install(path, guid, version, consume, review, previous, operation) {
      if (operation?.signal.aborted) return false;
      const current = await lookup(guid);
      if (operation?.signal.aborted) return false;
      const expected = current && selection(current.digest, current.enabled);
      if (previous ? !expected || previous.selection !== expected || current?.id !== review.id || review.retained
        || !samePolicy(previous.updates, current.updates) : !!current)
        throw new Error('configuration-changed');
      const guarded = path + '&' + new URLSearchParams({ catalogOwner: review.owner }) + '&'
        + (expected ? expected + '&' + policyQuery(current?.updates) : 'installOnly=true&retained=' + review.retained)
        + '&includeNodeDetails=true';
      const automatic = current?.updates?.source === review.source && current.updates.enabled;
      /** @param {Response} response */
      async function verify(response) {
        const receipt = await response.json();
        if (!validPackage(receipt) || typeof receipt.enabled !== 'boolean'
          || typeof receipt.guid !== 'string' || !adminGuid.test(receipt.guid)) throw new Error('response');
        const row = await installed(guid);
        if (receipt.id !== review.id || receipt.version !== version || review.retained && receipt.enabled || !verified(row, receipt)
          || row.updates?.source !== review.source || row.updates.enabled !== automatic
          || current && (current.id !== row.id || current.enabled !== row.enabled)) throw new Error('configuration-changed');
        return { name: row.name, version: row.version, enabled: row.enabled };
      }
      if (!operation) {
        consume();
        return verify(await request(guarded, { method: 'POST', timeoutMs: 15 * 60_000 }));
      }
      const { id, signal } = operation;
      if (!adminGuid.test(id) || /^0+$/.test(id.replaceAll('-', ''))) throw new Error('forbidden');
      const suffix = 'installationId=' + encodeURIComponent(id);
      let pending = true;
      /** @type {Promise<boolean> | undefined} */
      let cancellation;
      async function cancelAttempt() {
        // A DELETE on another connection can reach the server before the POST.
        // Retry only this particular attempt while its install remains pending.
        for (const delay of [0, 150, 500, 1500]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          if (!pending) break;
          try {
            await request('Packages/Installing/' + guid + '?' + suffix, { method: 'DELETE' });
            return true;
          } catch (error) {
            if (/** @type {{status?: number}} */ (error)?.status !== 409) break;
          }
        }
        return false;
      }
      const cancel = () => { cancellation = cancelAttempt(); };
      consume();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await request(guarded + '&' + suffix, { method: 'POST', timeoutMs: 15 * 60_000 });
        pending = false;
        return verify(response);
      } catch (error) {
        pending = false;
        if (/** @type {{status?: number}} */ (error)?.status === 409 && await cancellation) return false;
        throw error;
      } finally {
        pending = false;
        signal.removeEventListener('abort', cancel);
      }
    },
    async change(path, method, selected, id, verb, policy) {
      await write(path + '?' + selected + '&' + policyQuery(policy), method);
      const current = await lookup(id);
      if (verb === 'Uninstall' ? current !== undefined :
        !current || !samePolicy(current.updates, policy) || current.digest !== new URLSearchParams(selected).get('installedDigest') ||
        current.enabled !== (verb === 'Enable') || current.status !== (verb === 'Enable' ? 'Active' : 'Disabled') ||
        !current.enabled && current.features.length > 0) throw new Error('configuration-changed');
    },
    async changeUpdates(id, selected, policy) {
      const previous = new URLSearchParams(selected);
      await write('Plugins/' + id + '/UpdatePolicy', 'POST', { installedDigest: previous.get('installedDigest'),
        enabled: previous.get('enabled') === 'true', source: policy.source, autoUpdate: !policy.enabled });
      const current = await installed(id);
      if (selection(current.digest, current.enabled) !== selected || current.updates?.source !== policy.source
        || current.updates.enabled === policy.enabled || !policy.enabled && current.updates.address !== policy.address)
        throw Error('configuration-changed');
    },
    async dashboard(id, expected, name) {
      if (!adminGuid.test(id) || typeof expected !== 'string'
        || !/^installedDigest=[a-f0-9]{64}&enabled=(?:true|false)$/.test(expected)) throw Error('forbidden');
      const path = 'Plugins/' + id + '/ConfigurationPage';
      try {
        return await request(name === undefined ? path + 's?' + expected : path + '?' + expected + '&' + new URLSearchParams({ name }));
      } catch (error) {
        const status = /** @type {{status?: number}} */ (error)?.status;
        if (status === 404 || status === 409) throw Error('configuration-changed');
        throw error;
      }
    },
    async configuration(id, locale, expected) {
      const row = await installed(id);
      const selected = selection(row.digest, row.enabled);
      if (expected !== undefined && expected !== selected) throw new Error('configuration-changed');
      const review = await configurationEditor(request)('Plugins/' + id + '/Configuration');
      const settings = row.settings === undefined ? undefined
        : await packageSettings(row.settings, review.document, row.enabled && row.status === 'Active', locale,
          async () => (await request('Library/MediaFolders')).json(), async () => (await request('Users')).json());
      // Only interpret the response using declarations from the same package.
      // This also protects legacy HTML forms during a same-version upgrade.
      const after = await installed(id);
      if (!matches(row, after) || row.status !== after.status || JSON.stringify(row.overrides) !== JSON.stringify(after.overrides))
        throw new Error('configuration-changed');
      if (row.overrides !== undefined) {
        if (!settings || !row.enabled || row.status !== 'Active' || !Array.isArray(row.overrides)
          || new Set(row.overrides).size !== row.overrides.length
          || row.overrides.some(key => !settings.fields.some(field => field.id === key))) throw new Error('response');
        settings.overrides = row.overrides;
      }
      return { selection: selected, review, settings };
    },
  };
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-packages.mjs').PackagePage} */
export function nodePackages(request) {
  const page = 'local-packages';
  /** @type {Review | undefined} */
  let review;
  let busy = false;

  const installed = () => installedPackages(request);

  /** @param {string} path @param {Record<string, unknown>} data */
  async function post(path, data) {
    return request(path, { method: 'POST', body: JSON.stringify(data), timeoutMs: 120_000 });
  }

  return {
    link: { value: page, label: 'Server directories and plugin caches' },
    async load(tr) {
      const rows = await installed();
      const baselineSnapshot = { page, rows, review };
      if (review) {
        const { candidate, previous, path } = review;
        const current = rows.find(row => row.id === candidate.id);
        const changed = !sameInstallation(previous, current);
        const removesSource = previous?.updates && tr('Installing from a directory disconnects this plugin from its update repository.');
        const title = candidate.name + ' ' + candidate.version;
        const operation = previous ? tr('Update {name}', { name: title }) : tr('Install {version}', { version: title });
        const prompt = previous
          ? tr('Update {name} from {url}? Only install trusted plugins. They run on your server.', { name: title, url: path })
          : tr('Install {name} from {url}? Only install trusted plugins. They run on your server.', { name: title, url: path });
        const details = [path, candidate.packageName, candidate.id, candidate.guid, candidate.owner, candidate.targetAbi && 'ABI ' + candidate.targetAbi,
          'SHA-256 ' + candidate.digest, previous && tr('Installed version') + ' · ' + describe(previous, tr),
          !candidate.sameOwner && tr('This plugin ID belongs to another package or configuration store.'),
          candidate.sameOwner && candidate.retained && tr('Reinstalling will reuse the saved data and settings.'),
          candidate.sameOwner && !changed && candidate.compatible && removesSource,
          candidate.sameOwner && !changed && candidate.compatible && tr('Status after installation') + ' · ' +
            (candidate.enabled ? tr('Enabled') : tr('Disabled')),
          changed && tr('The installed plugin changed. Inspect the directory again.'),
          !candidate.compatible && tr('This package requires an incompatible server version.')].filter(Boolean).join('\n');
        return { schema: { version: 1, sections: [{ id: 'directory', title: tr('Review package'), fields: [
          { id: 'details', kind: 'status-card', label: title },
          ...(!changed && candidate.compatible && candidate.sameOwner ? [action('applyPackage', operation, [prompt,
            candidate.retained && tr('Reinstalling will reuse the saved data and settings.'),
            removesSource,
            tr('Status after installation') + ' · ' + (candidate.enabled ? tr('Enabled') : tr('Disabled')),
          ].filter(Boolean).join('\n'))] : []),
          action('cancelReview', tr('Discard review'), tr('Discard this review and return to the directory entry?')),
        ] }] }, values: { details }, baselineSnapshot };
      }
      /** @type {import('../../plugin-sdk/src/index.ts').UiSchemaSection[]} */
      const sections = [{ id: 'directory', title: tr('Install or update from a server directory'), fields: [
        { id: 'packagePath', kind: 'text', label: tr('Package directory'), required: true,
          description: tr('Enter the absolute path on the server that contains package.json. Media library mounts use a separate namespace.') },
        action('inspectPackage', tr('Inspect package'), tr('Read the manifest and verify the files without running the plugin?')),
      ] }];
      if (rows.length) sections.push({ id: 'cache', title: tr('Plugin cache'), fields: [
        { id: 'cachePlugin', kind: 'select', label: tr('Installed plugin'), required: true,
          options: rows.map(row => ({ value: row.id, label: describe(row, tr) })) },
        action('clearCache', tr('Clear plugin cache'), tr('Clear the selected plugin’s cache? An enabled plugin will stop and restart.')),
      ] });
      return { schema: { version: 1, sections }, values: { packagePath: '', ...(rows[0] && { cachePlugin: rows[0].id }) }, baselineSnapshot };
    },
    async act(id, inputs, baseline, tr, consume) {
      if (busy || baseline.review !== review) throw new Error('configuration-changed');
      busy = true;
      try {
        if (id === 'cancelReview' && review) {
          consume();
          review = undefined;
          return { outcome: 'completed', message: tr('Package review discarded.') };
        }
        if (id === 'inspectPackage' && !review) {
          const path = inputs.packagePath;
          if (typeof path !== 'string' || !/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(path) || /[\0\r\n]/.test(path)) throw new Error('invalid-setting');
          const candidate = await (await post('Plugins/Inspect', { path })).json();
          if (!validPackage(candidate) || typeof candidate.guid !== 'string' || !adminGuid.test(candidate.guid) || typeof candidate.compatible !== 'boolean'
            || typeof candidate.packageName !== 'string' || !candidate.packageName.trim()
            || typeof candidate.enabled !== 'boolean' || typeof candidate.sameOwner !== 'boolean'
            || typeof candidate.retained !== 'boolean' || candidate.retained && (candidate.enabled || candidate.installedDigest !== null)
            || candidate.installedDigest !== null && (typeof candidate.installedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.installedDigest))
            || typeof candidate.owner !== 'string' || typeof candidate.targetAbi !== 'string'
            || typeof candidate.name !== 'string' || !candidate.name.trim()) throw new Error('response');
          const previous = (await installed()).find(row => row.id === candidate.id);
          if (previous && previous.guid !== candidate.guid) throw new Error('response');
          if (candidate.installedDigest !== (previous?.digest ?? null) || previous && previous.enabled !== candidate.enabled)
            throw new Error('configuration-changed');
          consume();
          review = { path, candidate, previous };
          return { outcome: 'completed', message: tr('Package inspected. No changes were made.') };
        }
        if (id === 'clearCache' && !review && Array.isArray(baseline.rows)) {
          const row = baseline.rows.find(item => item.id === inputs.cachePlugin);
          if (!row) throw new Error('invalid-setting');
          if (!sameInstallation(row, (await installed()).find(item => item.id === row.id))) throw new Error('configuration-changed');
          const query = selection(row.digest, row.enabled) + '&' + policyQuery(row.updates);
          consume();
          await request('Plugins/' + row.id + '/Cache?' + query, { method: 'DELETE', timeoutMs: 120_000 });
          return { outcome: 'completed', message: tr('Cleared the cache for {name}.', { name: row.name }) };
        }
        if (id !== 'applyPackage' || !review?.candidate.compatible || !review.candidate.sameOwner || Object.keys(inputs).length)
          throw new Error('forbidden');
        const { path, candidate, previous } = review;
        const current = (await installed()).find(row => row.id === candidate.id);
        if (!sameInstallation(previous, current)) throw new Error('configuration-changed');
        const data = { path, checksum: candidate.digest };
        consume();
        review = undefined;
        if (previous) await post('Plugins/' + previous.id + '/Update', { ...data, installedDigest: previous.digest, enabled: previous.enabled,
          installedSource: previous.updates?.source ?? 'none', installedAutoUpdate: previous.updates?.enabled });
        else await post('Plugins/Install', { ...data, retained: candidate.retained });
        const result = (await installed()).find(row => row.id === candidate.id);
        if (!result || result.updates || !verified(result, candidate)) throw new Error('configuration-changed');
        return { outcome: 'completed', message: describe(result, tr) };
      } catch (error) {
        if (/** @type {{status?: number}} */ (error)?.status === 409) {
          review = undefined;
          throw new Error('configuration-changed');
        }
        throw error;
      } finally { busy = false; }
    },
  };
}
