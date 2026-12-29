// @ts-check
import { adminGuid } from '../media-browser-controls.mjs';
import { display, json, record, rows } from '../media-browser-values.mjs';

/** @typedef {import('../media-browser-packages.mjs').ChannelCatalog} ChannelCatalog */
/** @typedef {import('../media-browser-values.mjs').WireObject} WireObject */

const directory = 'Packages?TargetSystems=Server&IsAdult=false&PackageType=UserInstalled';
const numeric = /^\d+(?:\.\d+){1,3}$/;

/** @param {unknown} value */
function identifier(value) {
  if (typeof value !== 'string' || !adminGuid.test(value) || /^0+$/.test(value.replace(/-/g, ''))) throw Error('response');
  return value;
}
/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

/** @param {unknown} value */
function name(value) {
  if (typeof value !== 'string' || !value || display(value) !== value) throw Error('response');
  return value;
}

/** @param {WireObject} row */
function serverPackage(row) {
  return row.targetSystem === 'Server' && row.isAdult !== true &&
    (row.packageType == null || row.packageType === 'UserInstalled');
}

/** @param {WireObject} row */
function summary(row) {
  const title = name(row.name);
  if (/[/\\]/.test(title) || title === '.' || title === '..') throw Error('response');
  return { guid: identifier(row.guid), name: title, owner: display(row.owner) };
}

/** @param {unknown} value */
function text(value) { return typeof value === 'string' ? value : ''; }

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @param {string} root @returns {ChannelCatalog} */
export function serverPackages(request, root) {
  /** @param {string} path */
  const read = async path => json(await request(path, { timeoutMs: 120_000 }));
  async function packages() {
    const list = rows(await read(directory)).filter(serverPackage).map(summary);
    if (new Set(list.map(item => key(item.guid))).size !== list.length) throw Error('response');
    return list;
  }
  return {
    packages,
    async installations() {
      const list = rows(await read('Plugins')).map(row => {
        const version = text(row.Version);
        if (!numeric.test(version)) throw Error('response');
        // The dashboard grants removal to administrators. Respect explicit
        // restrictions on individual packages and never offer activation URLs.
        return { Id: identifier(row.Id), Name: name(row.Name), Version: version,
          Status: display(row.Status, 'Installed'),
          CanUninstall: row.CanUninstall !== false && row.IsCorePlugin !== true };
      });
      // Removal addresses only the GUID. Multiple versions cannot be disambiguated.
      if (new Set(list.map(item => key(item.Id))).size !== list.length) throw Error('response');
      return list;
    },
    async detail(id) {
      if (!adminGuid.test(id)) throw Error('forbidden');
      const current = (await packages()).find(item => item.guid === id);
      if (!current) throw Error('configuration-changed');
      const info = await read('Packages/' + encodeURIComponent(current.name) + '?' + new URLSearchParams({ AssemblyGuid: id }));
      if (!record(info) || !serverPackage(info) || JSON.stringify(summary(info)) !== JSON.stringify(current))
        throw Error('configuration-changed');
      const versions = rows(info.versions).map(release => {
        const version = text(release.versionStr), channel = text(release.classification);
        if (!numeric.test(version) || !/^[a-z][a-z0-9._-]{0,31}$/i.test(channel)) throw Error('response');
        // Some catalogs hide both archive and repository addresses. Show the
        // actual catalog endpoint in that case. No archive is fetched here.
        const source = text(release.sourceUrl), repository = text(release.repositoryUrl);
        return { version, channel, repositoryName: display(release.repositoryName),
          repositoryUrl: repository || source || new URL('Packages', root).href,
          sourceUrl: repository ? source : '', checksum: display(release.checksum),
          targetAbi: display(release.targetAbi), changelog: display(release.description) };
      });
      return { ...current, description: display(info.shortDescription), overview: display(info.overview),
        premium: info.isPremium === true, imageUrl: text(info.imageUrl), versions };
    },
    async install(pkg, release, previous) {
      if (!release.channel) throw Error('forbidden');
      const query = new URLSearchParams({ updateClass: release.channel, AssemblyGuid: pkg.guid, version: release.version });
      await request('Packages/Installed/' + encodeURIComponent(pkg.name) + '?' + query,
        { method: 'POST', timeoutMs: 15 * 60_000 });
      // Some builds only expose the loaded assembly until the next restart.
      // A successful submission alone cannot prove which channel was installed.
      const current = await this.installations().catch(() => undefined);
      const saved = current?.find(row => key(row.Id) === key(pkg.guid));
      return !!saved && saved.Version === release.version && previous?.Version !== saved.Version
        && ['Installed', 'Active', 'Disabled', 'Restart'].includes(saved.Status);
    },
    async uninstall(plugin) {
      await request('Plugins/' + plugin.Id + '/Delete', { method: 'POST' });
      const current = await this.installations().catch(() => undefined);
      return !!current && !current.some(row => key(row.Id) === key(plugin.Id));
    },
  };
}
