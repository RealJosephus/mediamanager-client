// @ts-check
import { key, record } from './presentation-cards.mjs';
import { atLeast } from './presentation.mjs';
import { metadataPage, validMetadataId } from './metadata-page.mjs';
import { readInt64Field, writeInt64Field } from './media-browser-configuration.mjs';
import { metadataForm } from './metadata-form.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {Record<string, any>} Row */

/** @param {Translate} tr @param {Request} request
 * @param {{ currentUser?: string, metadataFormat?: 'item' | 'linked', reviewConfiguration?: Review,
 *   metadataLockIds?: Readonly<Record<string, number>> }} options */
export function metadataEditor(tr, request, options) {
  const { currentUser, metadataFormat, reviewConfiguration } = options;
  const linked = metadataFormat === 'linked';
  /** @param {string} page */
  const owns = page => !!metadataFormat && page.startsWith('metadata:');

  /** @param {string} path */
  const read = async path => record(await (await request(path)).json());
  async function authorize() {
    if (!validMetadataId(currentUser)) throw new Error('forbidden');
    const account = await read('Users/' + currentUser);
    if (key(account.Id) !== key(currentUser) || account.Policy?.IsAdministrator !== true || account.Policy.IsDisabled) {
      throw new Error('forbidden');
    }
    return currentUser;
  }

  /** @param {string} page */
  async function open(page) {
    const id = page.slice('metadata:'.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const user = await authorize();
    const target = 'Items/' + id, path = target + '/MetadataEditor';
    const version = reviewConfiguration ? undefined : (await read('System/Info/Public')).Version;
    const review = await reviewConfiguration?.(path);
    const info = review ? record(review.document) : await read(path);
    const response = await request('Users/' + user + '/' + target);
    const item = record(readInt64Field(await response.text(), 'RunTimeTicks'));
    if (key(item.Id) !== key(id) || !metadataPage(item)) throw new Error('configuration-changed');
    // Choices and the full item come from separate endpoints. Verify that
    // both reads belong to the same snapshot before exposing any inputs.
    if (review) await (await review.write(path, { method: 'GET' })).arrayBuffer();
    const profile = { linked, lockIds: options.metadataLockIds, originalLanguage: !linked && (!!review || atLeast(version, '12.0')),
      dateLocks: linked && atLeast(version, '4.11.0.25') };
    const form = metadataForm(tr, item, info, profile);
    /** @type {AdminState} */
    const state = { schema: form.schema, values: form.values, editableFields: form.editableFields,
      baselineSnapshot: { page, type: item.Type, profile, fields: form.baseline } };
    return { state, target, review, form };
  }

  /** @param {string} page */
  const load = async page => (await open(page)).state;

  /** @param {string} page @param {AdminState['baselineSnapshot']} baseline
   * @param {Readonly<Record<string, unknown>>} changes */
  async function save(page, baseline, changes) {
    const { state, target, review, form } = await open(page);
    if (baseline.page !== page || baseline.type !== state.baselineSnapshot.type ||
        JSON.stringify(baseline.profile) !== JSON.stringify(state.baselineSnapshot.profile)) throw new Error('configuration-changed');
    if (!Object.keys(changes).length) return state;
    const payload = form.apply(record(baseline.fields), changes);
    const body = payload.RunTimeTicks != null ? writeInt64Field(payload, 'RunTimeTicks') : JSON.stringify(payload);
    await authorize();
    await (review?.write ?? request)(target, { method: 'POST', body });
    return load(page);
  }

  return { owns, load, save };
}
