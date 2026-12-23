// @ts-check

import { readArtwork, uploadImage } from './artwork-data.mjs';
import { action, configurationPath } from './media-browser-controls.mjs';

/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
const resource = 'Branding/Splashscreen';
const settings = configurationPath('Branding');

/** @param {unknown} document */
function location(document) {
  const record = /** @type {{ SplashscreenEnabled?: unknown; SplashscreenLocation?: unknown }} */ (document);
  if (typeof record?.SplashscreenEnabled !== 'boolean') throw new Error('response');
  const value = record.SplashscreenLocation;
  if (value != null && typeof value !== 'string') throw new Error('response');
  return value?.trim() ? value : '';
}

/**
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {import('./media-browser-admin.mjs').ReviewConfiguration} [review]
 */
export function splashscreenAdmin(tr, request, review) {
  const submitted = new WeakSet();
  /** @param {Snapshot} record @returns {import('../plugin-sdk/src/index.ts').UiSchemaSection} */
  function controls(record) {
    const present = !!location(record);
    const image = tr('Custom splash screen');
    /** @type {Field[]} */
    const fields = [];
    if (present) fields.push({ id: 'previewSplashscreen', kind: 'image-preview', label: image });
    fields.push({ ...action('uploadSplashscreen', present ? tr('Replace {image}', { image }) : tr('Upload {image}', { image }),
      present ? tr('Replace the custom splash screen on this server?') : tr('Upload a custom splash screen to this server?')),
      attachment: 'image' });
    if (present) fields.push(action('deleteSplashscreen', tr('Remove {image}', { image }),
      tr('Delete the custom splash screen and use the generated image when available?')));
    return { id: 'splashscreen', title: image, fields };
  }

  async function current() {
    const checked = await review?.(settings);
    const document = checked ? checked.document : await (await request(settings)).json();
    return { path: location(document), tag: checked?.revisionTag, write: checked?.write ?? request };
  }

  /** @param {Snapshot} baseline */
  async function verify(baseline) {
    if (baseline.page !== 'Branding' || submitted.has(baseline)) throw new Error('configuration-changed');
    const before = location(baseline.record);
    const latest = await current();
    if (latest.path !== before || baseline.brandingTag !== latest.tag || submitted.has(baseline)) throw new Error('configuration-changed');
    return latest;
  }

  /** @param {Snapshot} baseline @param {string} field */
  async function readImage(baseline, field) {
    if (field !== 'previewSplashscreen' || !location(baseline.record)) throw new Error('forbidden');
    const { path } = await verify(baseline);
    const image = await readArtwork(request, resource, undefined, /\.png$/i.test(path) ? 'Png' : 'Jpg');
    await verify(baseline);
    return image;
  }

  /** @param {string} id @param {Snapshot} values @param {Snapshot} baseline @param {() => void} ensure */
  async function act(id, values, baseline, ensure) {
    const upload = id === 'uploadSplashscreen';
    if (!upload && (id !== 'deleteSplashscreen' || !location(baseline.record))) throw new Error('forbidden');
    if (Object.keys(values).length !== (upload ? 1 : 0)) throw new Error('invalid-setting');
    const init = upload ? uploadImage(values[id]) : { method: 'DELETE' };
    const previous = await verify(baseline);
    ensure();
    if (submitted.has(baseline)) throw new Error('configuration-changed');
    submitted.add(baseline);
    await previous.write(resource, init);
    const saved = await current();
    if (upload ? !saved.path : !!saved.path) throw new Error('configuration-changed');
    return { outcome: /** @type {const} */ ('completed'), message: tr('Images updated.') };
  }

  return { controls, readImage, act };
}
