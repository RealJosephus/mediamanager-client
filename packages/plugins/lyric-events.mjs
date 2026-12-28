// @ts-check

import { validId, record } from './presentation-cards.mjs';
import { records } from './metadata-values.mjs';

/** @param {unknown} ticks */
function time(ticks) {
  const value = typeof ticks === 'string' && /^\d+$/.test(ticks) ? Number(ticks) : ticks;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The linked Web client renders a text fragment in HTML. Decode exactly
 * once into plain text for the player and the administrative preview.
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {string} id @param {string} source @param {number} index */
export async function lyricEvents(request, id, source, index) {
  if (!validId(id) || !validId(source) || /\x7f/.test(id + source) || !Number.isSafeInteger(index) || index < 0) throw Error('response');
  const path = 'Items/' + encodeURIComponent(id) + '/' + encodeURIComponent(source) + '/Subtitles/' + index + '/Stream.js';
  const result = record(await (await request(path, { cache: 'no-store' })).json());
  if (!Array.isArray(result.TrackEvents)) throw Error('response');
  return records(result.TrackEvents).map(event => {
    if (typeof event.Text !== 'string') throw Error('response');
    const Text = String(event.Text).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    const Start = time(event.StartPositionTicks), end = time(event.EndPositionTicks);
    return { Text, Start, End: Start !== undefined && end !== undefined && end > Start ? end : undefined };
  });
}
