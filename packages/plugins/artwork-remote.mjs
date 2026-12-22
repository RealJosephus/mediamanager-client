// @ts-check

import { validImagePreview } from '../plugin-sdk/src/image-data.ts';
import { record } from './presentation-cards.mjs';
import { action } from './media-browser-controls.mjs';
import { imageTypes, dimensions, pageSize } from './artwork-fields.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {{provider: string, type: string}} Source */
/** @typedef {Source & {all: boolean, start: number}} Search */
/** @typedef {Search & {url: string, preview: string, info: string}} Result */

/** @param {unknown} value */
export function publicUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && validImagePreview(value) ? value : undefined;
}

/** @param {Request} request @param {string} resource @param {boolean} original */
async function sources(request, resource, original) {
  const providers = await (await request(resource + '/Providers')).json();
  if (!Array.isArray(providers)) throw new Error('response');
  /** @type {Source[]} */
  const choices = [];
  for (const entry of providers) {
    const { Name: provider, SupportedImages: types } = record(entry);
    if (typeof provider !== 'string' || !provider.trim() || !Array.isArray(types)) throw new Error('response');
    for (const type of imageTypes.keys()) if (!(original && type === 'Primary') && types.includes(type)
      && !choices.some(option => option.provider === provider && option.type === type)) choices.push({ provider, type });
  }
  return choices;
}

/** @param {Translate} tr @param {Request} request @param {string} resource @param {Search} search */
async function query(tr, request, resource, search) {
  const params = new URLSearchParams({ ProviderName: search.provider, Type: search.type, StartIndex: String(search.start),
    Limit: String(pageSize), IncludeAllLanguages: String(search.all) });
  const result = record(await (await request(resource + '?' + params, { timeoutMs: 60000 })).json());
  if (!Array.isArray(result.Images) || result.Images.length > pageSize) throw new Error('response');
  /** @type {Result[]} */
  const images = result.Images.map(entry => {
    const row = record(entry);
    const url = publicUrl(row.Url);
    if (!url || (row.ProviderName && row.ProviderName !== search.provider) || (row.Type && row.Type !== search.type)) throw new Error('response');
    const info = [dimensions(tr, row), typeof row.Language === 'string' && row.Language].filter(Boolean).join(' · ');
    return { ...search, url, preview: publicUrl(row.ThumbnailUrl) ?? url, info };
  });
  const total = result.TotalRecordCount;
  const more = images.length > 0 && (Number.isSafeInteger(total) && total > 0
    ? search.start + images.length < total : images.length === pageSize);
  return { images, more };
}

/** @param {Translate} tr @param {Request} request @param {string} resource @param {string} title @param {Search} [search] @param {boolean} [original] */
export async function remoteArtwork(tr, request, resource, title, search, original = false) {
  const providers = await sources(request, resource, original);
  /** @type {Map<string, string>} */
  const previews = new Map();
  /** @type {Map<string, Result>} */
  const downloads = new Map();
  /** @type {Map<string, number>} */
  const pages = new Map();
  /** @type {Field[]} */
  const fields = [];
  /** @type {Record<string, unknown>} */
  const values = {};
  const providerKey = 'imageProvider', languageKey = 'allImageLanguages';
  const position = search ? providers.findIndex(row => row.provider === search.provider && row.type === search.type) : 0;
  if (position === -1) throw new Error('configuration-changed');
  if (providers.length) {
    const options = providers.map(({ provider, type }, index) => ({ value: String(index),
      label: provider + ' · ' + tr(imageTypes.get(type) ?? type) }));
    fields.push({ id: providerKey, kind: 'select', label: tr('Provider and image type'), required: true, options },
      { id: languageKey, kind: 'switch', label: tr('Include all languages') },
      action('searchImages', tr('Search images'), tr('Contact this provider and load previews directly on this device?')));
    values[providerKey] = String(position);
    values[languageKey] = search?.all ?? false;
  } else fields.push({ id: 'noProviders', kind: 'status-card', label: tr('Online images'),
    description: tr('No image provider is available for this item.') });
  if (search) {
    const { images, more } = await query(tr, request, resource, search);
    if (search.start > 0) {
      fields.push(action('earlierResults', tr('Previous images'), tr('Show the previous images?')));
      pages.set('earlierResults', Math.max(0, search.start - pageSize));
    }
    const type = tr(imageTypes.get(search.type) ?? search.type);
    if (!images.length) fields.push({ id: 'noImages', kind: 'status-card', label: type, description: tr('No images found.') });
    images.forEach((row, i) => {
      const index = search.start + i;
      const name = type + ' ' + tr.number(index + 1);
      const label = [name, search.provider, row.info].filter(Boolean).join(' · ');
      const preview = 'candidate' + index, command = 'download' + index;
      fields.push({ id: preview, kind: 'image-preview', label },
        action(command, tr('Use {image}', { image: name }), search.type === 'Backdrop'
          ? tr('Add {image} to {title}?', { image: name, title })
          : tr('Use {image} for {title}? The current image will be replaced.', { image: name, title })));
      previews.set(preview, row.preview);
      downloads.set(command, row);
    });
    if (more) {
      fields.push(action('laterResults', tr('Next images'), tr('Show the next images?')));
      pages.set('laterResults', search.start + images.length);
    }
  }

  /** @param {string} id @param {Readonly<Record<string, unknown>>} draft */
  function command(id, draft) {
    if (Object.keys(draft).length !== 2 || typeof draft[providerKey] !== 'string' || typeof draft[languageKey] !== 'boolean') {
      throw new Error('invalid-setting');
    }
    const index = Number(draft[providerKey]), option = providers[index];
    if (!option || String(index) !== draft[providerKey]) throw new Error('invalid-setting');
    if (id === 'searchImages') return { search: { ...option, all: draft[languageKey], start: 0 } };
    if (!search || index !== position || draft[languageKey] !== search.all) throw new Error('invalid-setting');
    const start = pages.get(id);
    if (start !== undefined) return { search: { ...search, start } };
    const download = downloads.get(id);
    if (!download) throw new Error('forbidden');
    return { download };
  }

  /** @param {Result} selected */
  async function check(selected) {
    const sourceList = await sources(request, resource, original);
    if (!sourceList.some(row => row.provider === selected.provider && row.type === selected.type)) throw new Error('configuration-changed');
    const { images } = await query(tr, request, resource, selected);
    if (!images.some(row => row.url === selected.url && row.preview === selected.preview)) throw new Error('configuration-changed');
    return resource + '/Download?' + new URLSearchParams({
      Type: selected.type, ProviderName: selected.provider, ImageUrl: selected.url,
    });
  }
  return { section: { id: 'gallery', title: tr('Online images'), fields }, values, previews, command, check };
}
