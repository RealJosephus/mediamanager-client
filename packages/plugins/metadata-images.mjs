// @ts-check

import { openMetadataSnapshot } from './metadata-review.mjs';
import { readArtwork, uploadImage } from './artwork-data.mjs';
import { artworkFields } from './artwork-fields.mjs';
import { remoteArtwork } from './artwork-remote.mjs';
import { metadataPage, validMetadataId } from './metadata-page.mjs';
import { key, record } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./artwork-remote.mjs').Search} Search */
/** @typedef {Readonly<Record<string, unknown>>} Values */

const prefix = 'metadata:images:';

/** A photo's Primary can be the media itself. Keep it read-only unless both
 * identities show that the poster is separate. Never send paths to the host.
 * @param {unknown} value */
function fileIdentity(value) {
  if (typeof value !== 'string' || !value.trim()) return;
  const path = value.replaceAll('\\', '/');
  if (!/^(?:file:\/|\/|[a-z]:\/)/i.test(path)) return;
  try {
    const url = new URL(/^file:/i.test(path) ? path : 'file:' + path);
    return decodeURIComponent(url.host + url.pathname).normalize().toLowerCase();
  } catch { return; }
}

/** @param {Translate} tr @param {Request} request @param {() => Promise<string>} authorize
 * @param {boolean} linked @param {Review} [reviewConfiguration] */
export function imageEditor(tr, request, authorize, linked, reviewConfiguration) {
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @type {{page: string, search?: Search, offset?: number} | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(prefix);
  /** @param {string} id */
  const link = id => ({ value: prefix + id, label: tr('Edit images') });

  /** @param {string} id */
  async function inspect(id) {
    const user = await authorize();
    const item = 'Items/' + id, path = item + '/Images';
    const review = await reviewConfiguration?.(path + '?EnableImageRevision=true');
    const data = review ? review.document : await (await request(path)).json();
    if (!Array.isArray(data)) throw new Error('response');
    const rows = data.map(record);
    const current = record(await (await request('Users/' + user + '/' + item)).json());
    if (key(current.Id) !== key(id) || !metadataPage(current)) throw new Error('configuration-changed');
    if (review) await (await review.write(path, { method: 'GET' })).arrayBuffer();
    const media = fileIdentity(current.Path);
    const primary = fileIdentity(rows.find(row => row.ImageType === 'Primary')?.Path);
    const original = current.Type === 'Photo' && (!media || !primary || media === primary);
    const version = JSON.stringify([current.Name, current.Type, current.Path, current.ImageTags, current.PrimaryImageTag,
      current.BackdropImageTags, rows, review?.revisionTag]);
    return { version, rows, path, original, title: String(current.Name ?? id), resource: item + '/RemoteImages', review };
  }

  /** @param {string} page */
  async function open(page) {
    const [id, mode, ...other] = page.slice(prefix.length).split(':');
    if (!owns(page) || !validMetadataId(id) || other.length || (mode !== undefined && mode !== 'online')) throw new Error('forbidden');
    const cursor = next?.page === page ? next : undefined;
    next = undefined;
    const { rows, path, title, version, resource, original } = await openMetadataSnapshot(cursor, () => inspect(id));
    const local = mode ? undefined : artworkFields(tr, rows, cursor?.offset ?? 0, title, original);
    const online = mode ? await remoteArtwork(tr, request, resource, title, cursor?.search, original) : undefined;
    return { page, id, path, version, local, online, search: cursor?.search, used: false,
      seen: /** @type {Map<string, Promise<string>>} */ (new Map()) };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    if (view.online) {
      const { section, values } = view.online;
      const actionDraftKeys = Object.fromEntries(Object.keys(values).map(id => [id, page + ':' + id]));
      return { schema: { version: 1, sections: [section] }, values, actionDraftKeys, baselineSnapshot };
    }
    if (!view.local) throw new Error('forbidden');
    return { schema: { version: 1, sections: view.local.sections }, values: {}, baselineSnapshot,
      pages: [{ value: page + ':online', label: tr('Online images') }] };
  }

  /** @param {Values} baseline */
  function current(baseline) {
    const view = revisions.get(baseline);
    if (!view || view.used || baseline.page !== view.page) throw new Error('configuration-changed');
    return view;
  }

  /** @param {Values} baseline @param {string} field */
  async function read(baseline, field) {
    const view = current(baseline);
    const url = view.online?.previews.get(field), target = view.local?.previews.get(field);
    if (!target && !url) throw new Error('forbidden');
    await authorize();
    current(baseline);
    if (url) return url;
    if (!target) throw new Error('forbidden');
    const prior = view.seen.get(target);
    if (prior) return prior;
    const pending = readArtwork(request, view.path + '/' + target);
    view.seen.set(target, pending);
    try {
      const data = await pending;
      current(baseline);
      return data;
    } catch (error) {
      if (view.seen.get(target) === pending) view.seen.delete(target);
      throw error;
    }
  }

  /** @param {string} action @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(action, values, baseline) {
    const view = current(baseline);
    await authorize();
    current(baseline);
    const { local, online, path, page } = view;
    let route;
    /** @type {import('../plugin-sdk/src/index.ts').SourceRequestInit} */
    let options = { method: 'POST' };
    /** @type {string[]} */
    const verify = [];
    const offset = local?.offset;
    if (online) {
      const result = online.command(action, values);
      if (result.search) {
        next = { page, search: result.search };
        view.used = true;
        return { outcome: 'completed', message: tr('Image search updated.') };
      }
      route = await online.check(result.download);
      options.timeoutMs = 120000;
    } else {
      const command = local?.commands.get(action);
      if (!command) throw new Error('forbidden');
      const keys = Object.keys(values);
      if (command.kind === 'upload' ? (keys.length !== 1 || keys[0] !== action) : keys.length) throw new Error('forbidden');
      if (command.kind === 'browse') {
        next = { page, offset: command.offset };
        view.used = true;
        return { outcome: 'completed', message: tr('Image list updated.') };
      }
      route = path + '/' + command.target;
      verify.push(command.target);
      if (command.kind === 'upload') options = uploadImage(values[action]);
      else if (command.kind === 'swap') {
        route += '/Index?newIndex=' + command.index;
        verify.push(command.other);
      } else if (linked) route += '/Delete';
      else options.method = 'DELETE';
    }

    // Some upstream image lists have neither a size nor a tag. Compare the
    // rendered bytes the administrator actually saw for each affected slot.
    if (!reviewConfiguration) for (const target of verify) {
      const seen = view.seen.get(target);
      if (seen && await seen !== await readArtwork(request, path + '/' + target)) throw new Error('configuration-changed');
    }
    const latest = await inspect(view.id);
    if (latest.version !== view.version) throw new Error('configuration-changed');
    await authorize();
    current(baseline);
    view.used = true;
    await (latest.review?.write ?? request)(route, options);
    next = { page, search: view.search, offset };
    return { outcome: 'completed', message: tr('Images updated.') };
  }

  return { owns, link, load, read, act, reset() { next = undefined; } };
}
