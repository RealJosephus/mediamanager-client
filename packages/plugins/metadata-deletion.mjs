// @ts-check

import { deletionPaths, verifyRemoval } from './media-browser-deletion.mjs';
import { action } from './media-browser-controls.mjs';
import { deletePrefix, deletionGrant, managePrefix, mediaDeletionPage, validMetadataId } from './metadata-page.mjs';
import { records, text } from './metadata-values.mjs';
import { key, record } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Record<string, any>} Row */
/** @typedef {Readonly<Record<string, unknown>>} Values */

/** @param {Translate} tr @param {Request} request
 * @param {{ currentUser?: string, metadataFormat?: 'item' | 'linked', itemOnly?: boolean, selfPolicy?: boolean,
 *   reviewDeletion?: Review, reviewConfiguration?: Review }} options
 * @param {(item: Row, policy: Row) => import('../plugin-sdk/src/index.ts').UiSchemaOption[]} sidecars */
export function deletionEditor(tr, request, options, sidecars) {
  const { currentUser, selfPolicy, itemOnly } = options;
  const linked = options.metadataFormat === 'linked';
  const review = options.reviewDeletion ?? options.reviewConfiguration;
  /** @type {WeakMap<Values, string>} */
  const revisions = new WeakMap();
  /** @param {string} page */
  const owns = page => page.startsWith(deletePrefix) || page.startsWith(managePrefix);
  /** @param {Row} item */
  const label = item => item.Type === 'Series' ? tr('Delete entire series') : tr('Delete media');
  /** @param {Row} item */
  function links(item) {
    const value = mediaDeletionPage(item);
    return value && item.CanDelete === true ? [{ value, label: label(item) }] : [];
  }

  /** @param {string} path */
  const read = async path => record(await (await request(path, { cache: 'no-store' })).json());
  /** @param {string} page */
  async function inspect(page) {
    const managing = page.startsWith(managePrefix);
    const id = page.slice((managing ? managePrefix : deletePrefix).length);
    if (!owns(page) || !validMetadataId(id) || !validMetadataId(currentUser)) throw new Error('forbidden');
    const user = await read(selfPolicy ? 'Users/Me' : 'Users/' + currentUser);
    const policy = record(user.Policy);
    if (key(user.Id) !== key(currentUser) || policy.IsDisabled ||
        !(itemOnly ? deletionGrant(policy) : policy.IsAdministrator === true)) throw new Error('forbidden');
    const path = 'Items/' + id, detail = 'Users/' + currentUser + '/' + path;
    const item = await read(detail);
    if (key(item.Id) !== key(id) || !mediaDeletionPage(item) || !text(item.Name).trim()) throw new Error('configuration-changed');
    if (!managing && !links(item).length) throw new Error('forbidden');
    const preview = path + '/DeleteInfo';
    const checked = !managing && review ? await review(preview) : undefined;
    if (checked && !checked.revisionTag) throw new Error('response');
    const paths = managing ? [] : checked ? deletionPaths(checked.document)
      : linked ? deletionPaths(await read(preview)) : item.Path && !/:\/\//.test(item.Path) ? deletionPaths({ Paths: [item.Path] }) : [];
    const sources = records(item.MediaSources).map(source =>
      [source.Id, source.ItemId, source.Type, source.Path, source.Size, source.RunTimeTicks, source.ETag]);
    const signature = JSON.stringify([page, currentUser, user.ServerId, item.ServerId, item.Id, item.Type, item.Name,
      item.ParentId, item.SeriesName, item.ParentIndexNumber, item.IndexNumber, item.ProductionYear, item.IsFolder,
      item.Path, item.Etag, item.ETag, item.DateLastSaved, item.DateCreated, item.ChildCount, item.RecursiveItemCount,
      item.PartCount, sources, paths, checked?.revisionTag]);
    return { managing, item, policy, path, detail, paths, signature, write: checked?.write ?? request };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const { managing, item, policy, paths, signature } = await inspect(page);
    const baselineSnapshot = { page };
    const episode = item.Type === 'Episode' ? [item.ParentIndexNumber, item.IndexNumber].filter(Number.isInteger).join('×') : '';
    const title = [text(item.SeriesName), episode, text(item.Name), text(item.ProductionYear)].filter(Boolean).join(' · ');
    /** @type {Field[]} */
    const fields = [{ id: 'mediaTitle', kind: 'status-card', label: tr('Title'), description: title }];
    const schema = { version: /** @type {const} */ (1), sections: [{ id: 'media', title: managing ? tr('Manage item') : label(item), fields }] };
    if (managing) {
      const pages = [...sidecars(item, policy), ...links(item)];
      if (!pages.length) throw new Error('forbidden');
      return { schema, values: {}, baselineSnapshot, pages };
    }
    if (['Series', 'Season'].includes(item.Type) && Number.isSafeInteger(item.RecursiveItemCount) && item.RecursiveItemCount >= 0) {
      fields.push({ id: 'mediaCount', kind: 'status-card', label: tr('Episodes on the server'), description: tr.number(item.RecursiveItemCount) });
    }
    for (const [index, path] of paths.entries()) fields.push({ id: 'mediaPath' + index, kind: 'status-card', label: tr('Path'), description: path });
    const folder = item.IsFolder === true || ['Series', 'Season', 'Folder', 'MusicAlbum', 'MusicArtist', 'PhotoAlbum'].includes(item.Type);
    const warning = folder
      ? tr('Delete {title} and all its contents from the server? This permanently removes the folder and its files for everyone.', { title })
      : tr('Permanently delete {title} from the server for everyone? The server may also remove related files and the containing folder.', { title });
    fields.push(action('deleteMedia', label(item), warning));
    revisions.set(baselineSnapshot, signature);
    return { schema, values: {}, baselineSnapshot };
  }

  /** @param {string} id @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, values, baseline) {
    if (id !== 'deleteMedia' || Object.keys(values).length || typeof baseline.page !== 'string' ||
        !baseline.page.startsWith(deletePrefix)) throw new Error('forbidden');
    const signature = revisions.get(baseline);
    if (!signature) throw new Error('configuration-changed');
    revisions.delete(baseline);
    const current = await inspect(baseline.page);
    if (signature !== current.signature) throw new Error('configuration-changed');
    await current.write(current.path + (linked ? '/Delete' : ''), { method: linked ? 'POST' : 'DELETE' });
    await verifyRemoval(() => request(current.detail, { cache: 'no-store' }));
    return { outcome: 'completed', message: tr('Media deleted.'), itemRemoved: true, refresh: false };
  }
  return { owns, links, load, act };
}
