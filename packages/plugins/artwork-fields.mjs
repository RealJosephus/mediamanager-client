// @ts-check

import { action } from './media-browser-controls.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Record<string, any>} Row */
/** @typedef {{kind: 'upload' | 'remove', target: string} | {kind: 'swap', target: string, other: string, index: number}
 * | {kind: 'browse', offset: number}} LocalCommand */

export const imageTypes = new Map([
  ['Primary', 'Poster'], ['Backdrop', 'Backdrop'], ['Logo', 'Logo'], ['Thumb', 'Thumbnail'],
  ['Banner', 'Banner'], ['Art', 'Clear art'], ['Disc', 'Disc'], ['Box', 'Box front'], ['BoxRear', 'Box back'], ['Menu', 'Menu'],
]);

export const pageSize = 8;

/** @param {Translate} tr @param {Row} row */
export function dimensions(tr, row) {
  return Number.isSafeInteger(row.Width) && Number.isSafeInteger(row.Height) && row.Width > 0 && row.Height > 0
    ? tr.number(row.Width) + ' × ' + tr.number(row.Height) : '';
}

/** @param {Translate} tr @param {Row[]} rows @param {number} start @param {string} title @param {boolean} original */
export function artworkFields(tr, rows, start, title, original = false) {
  /** @type {Map<string, LocalCommand>} */
  const commands = new Map();
  /** @type {Map<string, string>} */
  const previews = new Map();
  /** @type {Section[]} */
  const sections = [];
  let offset = 0;
  const types = new Map(imageTypes);
  if (rows.some(row => row.ImageType === 'Screenshot')) types.set('Screenshot', 'Screenshot');
  for (const [type, message] of types) {
    const images = rows.filter(row => row.ImageType === type);
    const protectedPhoto = original && type === 'Primary';
    if (protectedPhoto && !images.length) continue;
    const group = protectedPhoto ? tr('Original photo') : tr(message), multiple = type === 'Backdrop';
    if (multiple) {
      images.sort((a, b) => a.ImageIndex - b.ImageIndex);
      if (images.some((row, i) => row.ImageIndex !== i)) throw new Error('response');
      offset = Math.min(start, Math.max(0, Math.floor((images.length - 1) / pageSize) * pageSize));
    } else if (images.length > 1) throw new Error('response');
    /** @type {Field[]} */
    const fields = [];
    const begin = multiple ? offset : 0, end = Math.min(images.length, begin + pageSize);
    if (begin > 0) {
      fields.push(action('earlierImages', tr('Previous images'), tr('Show the previous images?')));
      commands.set('earlierImages', { kind: 'browse', offset: begin - pageSize });
    }
    for (let index = begin; index < end; index++) {
      const row = images[index], suffix = multiple ? String(index) : '', id = type + suffix;
      if (!row) throw new Error('response');
      const target = multiple ? type + '/' + index : type;
      const name = multiple ? group + ' ' + tr.number(index + 1) : group;
      const label = [name, dimensions(tr, row)].filter(Boolean).join(' · ');
      fields.push({ id: 'preview' + id, kind: 'image-preview', label });
      previews.set('preview' + id, target);
      if (protectedPhoto) continue;
      if (multiple) {
        for (const next of [index - 1, index + 1]) {
          if (next < 0 || next >= images.length) continue;
          const command = (next < index ? 'earlier' : 'later') + id;
          const values = { from: tr.number(index + 1), to: tr.number(next + 1) };
          fields.push(action(command, tr('Move backdrop {from} to {to}', values), tr('Swap backdrops {from} and {to}?', values)));
          commands.set(command, { kind: 'swap', target, other: type + '/' + next, index: next });
        }
      }
      fields.push(action('delete' + id, tr('Remove {image}', { image: name }), tr('Remove {image} from {title}?', { image: name, title })));
      commands.set('delete' + id, { kind: 'remove', target });
    }
    if (end < images.length) {
      fields.push(action('laterImages', tr('Next images'), tr('Show the next images?')));
      commands.set('laterImages', { kind: 'browse', offset: end });
    }
    if (!protectedPhoto) {
      const replace = !multiple && images.length > 0;
      const upload = action('upload' + type, replace ? tr('Replace {image}', { image: group }) : tr('Upload {image}', { image: group }),
        replace ? tr('Replace {image} for {title}?', { image: group, title }) : tr('Add {image} to {title}?', { image: group, title }));
      fields.push({ ...upload, attachment: 'image' });
      commands.set(upload.id, { kind: 'upload', target: type });
    }
    sections.push({ id: 'images' + type, title: multiple ? group + ' · ' + tr.number(images.length) : group, fields });
  }
  return { sections, commands, previews, offset };
}
