// @ts-check
import { key, record } from './presentation-cards.mjs';
import { atLeast } from './presentation.mjs';
import { metadataPage, subtitleGrants, validMetadataId } from './metadata-page.mjs';
import { readInt64Field, sameSetting, writeInt64Field } from './media-browser-configuration.mjs';
import { metadataForm } from './metadata-form.mjs';
import { metadataRefresh } from './metadata-refresh.mjs';
import { folderContentType } from './metadata-content-type.mjs';
import { imageEditor } from './metadata-images.mjs';
import { subtitleEditor } from './metadata-subtitles.mjs';
import { lyricEditor } from './metadata-lyrics.mjs';
import { linkedLyricEditor } from './metadata-linked-lyrics.mjs';
import { identificationEditor } from './metadata-identification.mjs';
import { versionEditor } from './metadata-versions.mjs';
import { deletionEditor } from './metadata-deletion.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {Record<string, any>} Row */

// The item endpoint can reorder these relations. Each credit is one unit:
// a correct set of names with swapped roles is still a failed update.
const unordered = new Set(['people', 'tags', 'genres', 'studios', 'fieldLocks', 'weekdays']);
/** @param {string} id @param {unknown} value */
function comparable(id, value) {
  if (id === 'overview' && typeof value === 'string') return value.replaceAll('\r\n', '\n');
  if (id.startsWith('provider:') && value === undefined) return '';
  if (Array.isArray(value) && unordered.has(id)) return value.map(row => JSON.stringify(row)).sort();
  return value;
}

/** @param {Translate} tr @param {Request} request
 * @param {{ currentUser?: string, metadataFormat?: 'item' | 'linked', reviewConfiguration?: Review, itemOnly?: boolean, selfPolicy?: boolean,
 *   metadataLockIds?: Readonly<Record<string, number>>, reviewDeletion?: Review }} options */
export function metadataEditor(tr, request, options) {
  const { currentUser = '', metadataFormat, reviewConfiguration } = options;
  const linked = metadataFormat === 'linked';
  const submitted = new WeakSet();
  /** @param {string} page */
  const owns = page => !!metadataFormat && page.startsWith('metadata:');

  /** @param {string} path */
  const read = async path => record(await (await request(path)).json());
  async function currentPolicy() {
    if (!validMetadataId(currentUser)) throw new Error('forbidden');
    const account = await read(options.selfPolicy ? 'Users/Me' : 'Users/' + currentUser);
    if (key(account.Id) !== key(currentUser) || account.Policy?.IsDisabled) throw new Error('forbidden');
    return record(account.Policy);
  }
  /** @param {'EnableLyricManagement'} [permission] */
  async function authorize(permission) {
    const policy = await currentPolicy();
    if (!(policy.IsAdministrator === true || options.itemOnly && permission && policy[permission] === true)) throw new Error('forbidden');
    return currentUser;
  }

  const images = imageEditor(tr, request, authorize, linked, reviewConfiguration);
  const subtitles = subtitleEditor(tr, request, async () => {
    const policy = await currentPolicy();
    const grants = subtitleGrants(policy, linked);
    if (!options.itemOnly && policy.IsAdministrator !== true || !grants.download && !grants.remove) throw new Error('forbidden');
    return { user: currentUser, download: grants.download, remove: grants.remove && (linked || !options.itemOnly) };
  }, linked, reviewConfiguration, options.itemOnly);
  const lyrics = !linked ? lyricEditor(tr, request, () => authorize('EnableLyricManagement'), reviewConfiguration, options.selfPolicy)
    : options.itemOnly ? undefined : linkedLyricEditor(tr, request, async () => {
      const policy = await currentPolicy();
      if (policy.IsAdministrator !== true) throw Error('forbidden');
      return { user: currentUser, remove: subtitleGrants(policy, true).remove };
    });
  const identify = options.itemOnly ? undefined : identificationEditor(tr, request, authorize, linked, reviewConfiguration);
  const versions = options.itemOnly ? undefined : versionEditor(tr, request, authorize, linked, reviewConfiguration);
  const removal = deletionEditor(tr, request, options, (item, policy) => {
    const grants = subtitleGrants(policy, linked);
    return [...(grants.download || grants.remove ? subtitles.links(item) : []),
      ...(policy.EnableLyricManagement === true ? lyrics?.links(item) ?? [] : [])];
  });
  const editors = [images, subtitles, lyrics, identify, versions];

  /** @param {string} id @param {boolean} initial */
  async function snapshot(id, initial) {
    const target = 'Items/' + id, path = target + '/MetadataEditor';
    for (let attempt = 0;; attempt++) {
      const policy = await currentPolicy();
      if (policy.IsAdministrator !== true) throw new Error('forbidden');
      const version = reviewConfiguration ? undefined : (await read('System/Info/Public')).Version;
      const review = await reviewConfiguration?.(path);
      const info = review ? record(review.document) : await read(path);
      const response = await request('Users/' + currentUser + '/' + target);
      const item = record(readInt64Field(await response.text(), 'RunTimeTicks'));
      if (key(item.Id) !== key(id) || !metadataPage(item)) throw new Error('configuration-changed');
      // A scanner can finish between these two reads. Discard both halves
      // once when opening a form. Never retry a write or its preflight.
      if (review) {
        try { await (await review.write(path, { method: 'GET' })).arrayBuffer(); }
        catch (error) {
          if (initial && attempt === 0 && error instanceof Error && error.message === 'configuration-changed') continue;
          throw error;
        }
      }
      return { item, info, target, version, review, grants: subtitleGrants(policy, linked) };
    }
  }

  /** @param {string} page @param {boolean} [initial] */
  async function open(page, initial = false) {
    images.reset();
    const id = page.slice('metadata:'.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const { item, info, target, version, review, grants } = await snapshot(id, initial);
    const profile = { linked, lockIds: options.metadataLockIds, originalLanguage: !linked && (!!review || atLeast(version, '12.0')),
      protectPhotos: !review && ['Photo', 'PhotoAlbum', 'Folder'].includes(item.Type),
      requireLists: !linked && !review && !atLeast(version, '12.0'),
      previews: ['Video', 'Movie', 'Series', 'Season', 'Episode', 'MusicVideo', 'Trailer', 'BoxSet'].includes(item.Type)
        && (!!review || atLeast(version, linked ? '4.9.1.1' : '10.10.2')),
      dateLocks: linked && atLeast(version, '4.11.0.25') };
    const form = metadataForm(tr, item, info, profile);
    const folder = linked ? undefined : folderContentType(tr, page, item, info);
    if (folder) form.schema.sections.push(folder.section);
    const refresh = metadataRefresh(tr, page, item.Name, profile, item.LockData === true);
    form.schema.sections.push(refresh.section);
    /** @type {AdminState} */
    const state = { schema: form.schema, values: { ...form.values, ...folder?.values, ...refresh.values }, editableFields: form.editableFields,
      pages: [images.link(id), ...(grants.download || grants.remove ? subtitles.links(item) : []),
        ...(lyrics?.links(item) ?? []), ...(identify?.links(item) ?? []),
        ...(versions?.links(item) ?? []), ...removal.links(item)],
      actionDraftKeys: { ...refresh.actionDraftKeys, ...folder?.actionDraftKeys },
      baselineSnapshot: { page, type: item.Type, profile, fields: form.baseline,
        folder: folder?.signature, tag: review?.revisionTag ?? item.Etag ?? item.ETag } };
    return { state, target, review, form, refresh, folder, item, info, profile };
  }

  /** @param {string} page */
  async function load(page) {
    const active = removal.owns(page) ? removal : editors.find(editor => editor?.owns(page));
    for (const editor of editors) if (editor !== active) editor?.reset();
    return active ? active.load(page) : (await open(page, true)).state;
  }

  /** @param {string} page @param {AdminState['baselineSnapshot']} baseline
   * @param {Readonly<Record<string, unknown>>} changes */
  async function prepareSave(page, baseline, changes) {
    const { item, info, profile, target, review, form } = await open(page);
    if (baseline.page !== page || baseline.type !== item.Type || !sameSetting(baseline.profile, profile)) throw Error('configuration-changed');
    const payload = form.apply(record(baseline.fields), changes);
    const body = payload.RunTimeTicks != null ? writeInt64Field(payload, 'RunTimeTicks') : JSON.stringify(payload);
    // Compare using the same conversion as a fresh item. This preserves
    // decimal ticks and normalizes optional fields, dates and provider keys.
    const expected = metadataForm(tr, { ...item, ...payload }, info, profile);
    await authorize();
    return {
      send: () => (review?.write ?? request)(target, { method: 'POST', body }),
      async confirm() {
        const saved = await open(page, true);
        if (saved.item.Type !== item.Type || !sameSetting(saved.profile, profile)) throw Error('configuration-unverified');
        for (const id of Object.keys(changes)) {
          if (!sameSetting(comparable(id, expected.values[id]), comparable(id, saved.form.values[id]))) {
            throw Error('configuration-unverified');
          }
        }
        return saved.state;
      },
    };
  }

  /** @param {string} page @param {string} id @param {Readonly<Record<string, unknown>>} values
   * @param {AdminState['baselineSnapshot']} baseline @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(page, id, values, baseline) {
    const active = removal.owns(page) ? removal : editors.find(editor => editor?.owns(page));
    if (active) return active.act(id, values, baseline);
    if (submitted.has(baseline)) throw new Error('configuration-changed');
    const { state, target, review, refresh, folder } = await open(page);
    const changeType = id === 'setFolderType';
    if (changeType && !baseline.folder) throw new Error('forbidden');
    // A provider can affect every field. Unlike a partial edit this requires
    // the whole reviewed item to still match, even for an image-only change.
    if (JSON.stringify(baseline) !== JSON.stringify(state.baselineSnapshot)) throw new Error('configuration-changed');
    const route = changeType && folder ? '/ContentType?' + folder.query(values) : '/Refresh?' + refresh.query(id, values);
    await authorize();
    if (submitted.has(baseline)) throw new Error('configuration-changed');
    submitted.add(baseline);
    await (review?.write ?? request)(target + route, { method: 'POST' });
    return { outcome: 'completed', message: changeType ? tr('Folder type saved. Scan the library to apply it.')
      : tr('Refresh queued. Reload the item after the server finishes.') };
  }

  /** @param {AdminState['baselineSnapshot']} baseline @param {string} field */
  function readImage(baseline, field) {
    return typeof baseline.page === 'string' && identify?.owns(baseline.page)
      ? identify.read(baseline, field) : images.read(baseline, field);
  }
  return { owns, load, prepareSave, act, readImage, authorize };
}
