// @ts-check
import { unfilteredMedia } from '../../plugin-sdk/src/index.ts';
import { rangeHeaders } from '../media-range-headers.mjs';
import { strongETag } from '../media-browser-configuration.mjs';

const windowSize = 16 * 1024;
/** @param {DataView} data @param {number} offset */
function uint64(data, offset) {
  return data.getUint32(offset) * 0x100000000 + data.getUint32(offset + 4);
}
/** @typedef {{ url: string; headers: Record<string, string> }} Grant */
/** @typedef {(offset: number, length: number) => Promise<DataView>} Read */

/** Read whole, bounded original-file ranges. Never concatenate bytes from
 * different representations. An untagged response can stand on its own.
 * @param {typeof fetch} transport @param {Grant} grant */
export async function fileRuntime(transport, grant) {
  const signal = AbortSignal.timeout(6000);
  let total = 0, requests = 0, base = 0, buffer = new Uint8Array(0);
  /** @type {string | undefined} */
  let validator;
  /** @type {Read} */
  const read = async (offset, length) => {
    if (!Number.isSafeInteger(offset + length) || offset < 0 || length < 1 || length > windowSize ||
      total && offset + length > total) throw Error('response');
    if (offset >= base && offset + length <= base + buffer.length) {
      return new DataView(buffer.buffer, offset - base, length);
    }
    if (++requests > 4 || total && !validator) throw Error('response');
    const end = Math.min(total || Infinity, offset + windowSize) - 1;
    const headers = new Headers(grant.headers);
    headers.set('Range', 'bytes=' + offset + '-' + end);
    if (validator) headers.set('If-Range', validator);
    const response = await transport(new URL(grant.url), {
      headers, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    const reader = response.body?.getReader();
    const abort = () => { void reader?.cancel().catch(() => {}); };
    signal.addEventListener('abort', abort);
    let done = false;
    try {
      if (response.status === 401 || response.status === 403) throw Error(response.status === 401 ? 'unauthorized' : 'forbidden');
      const fields = response.headers;
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(fields.get('Content-Range') ?? '');
      const size = Number(range?.[3]), last = Math.min(size - 1, end);
      if (!reader || response.status !== 206 || response.redirected || !range || !Number.isSafeInteger(size) ||
        size < offset + length || total && total !== size || Number(range[1]) !== offset || Number(range[2]) !== last ||
        fields.has('Content-Length') && fields.get('Content-Length') !== String(last - offset + 1) ||
        !/^identity$/i.test(fields.get('Content-Encoding') ?? 'identity') ||
        /^(?:text\/|multipart\/|application\/(?:json|xml))/i.test(fields.get('Content-Type') ?? '') ||
        !unfilteredMedia(fields, rangeHeaders)) throw Error('response');
      if (validator && strongETag(response) !== validator) throw Error('response');
      if (requests === 1 && fields.has('ETag') && !fields.get('ETag')?.startsWith('W/')) validator = strongETag(response);
      total = size;
      base = offset;
      buffer = new Uint8Array(last - offset + 1);
      let written = 0;
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) { done = true; break; }
        if (chunk.value.length > buffer.length - written) throw Error('response');
        buffer.set(chunk.value, written);
        written += chunk.value.length;
      }
      if (signal.aborted || written !== buffer.length) throw Error('response');
      return new DataView(buffer.buffer, 0, length);
    } finally {
      signal.removeEventListener('abort', abort);
      if (!done) abort();
      reader?.releaseLock();
    }
  };
  const signature = (await read(0, 8)).getUint32(0);
  const seconds = signature === 0x1a45dfa3 ? await matroskaDuration(read, total) : await movieDuration(read, total);
  return seconds && seconds > 0 && Number.isSafeInteger(Math.round(seconds * 10000000)) ? seconds : undefined;
}

/** ISO BMFF movie and fragment header durations share the movie timescale.
 * @param {Read} read @param {number} total */
async function movieDuration(read, total) {
  /** @param {number} at @param {number} end @param {string} type */
  async function find(at, end, type) {
    for (let count = 0; count < 128 && at + 8 <= end; count++) {
      const header = await read(at, 8);
      const name = String.fromCharCode(...new Uint8Array(header.buffer, header.byteOffset + 4, 4));
      let size = header.getUint32(0), start = at + 8;
      if (size === 1) {
        if (start + 8 > end) return;
        size = uint64(await read(start, 8), 0);
        start += 8;
      } else if (!size) size = end - at;
      if (!Number.isSafeInteger(at + size) || at + size < start || at + size > end) return;
      if (name === type) return { start, length: at + size - start, end: at + size };
      at += size;
    }
  }
  const movie = await find(0, total, 'moov');
  if (!movie) return;
  const header = await find(movie.start, movie.end, 'mvhd');
  if (!header || header.length < 100) return;
  const version = (await read(header.start, 1)).getUint8(0);
  if (version > 1 || version && header.length < 112) return;
  const times = await read(header.start + (version ? 20 : 12), version ? 12 : 8);
  const scale = times.getUint32(0);
  if (!scale) return;
  const duration = version ? uint64(times, 4) : times.getUint32(4);
  if (duration && Number.isSafeInteger(duration) && (version || duration !== 0xffffffff)) return duration / scale;
  const fragments = await find(movie.start, movie.end, 'mvex');
  if (!fragments) return;
  const fragment = await find(fragments.start, fragments.end, 'mehd');
  if (!fragment || fragment.length < 8) return;
  const data = await read(fragment.start, Math.min(12, fragment.length));
  const wide = data.getUint8(0);
  if (wide > 1 || wide && data.byteLength < 12) return;
  const ticks = wide ? uint64(data, 4) : data.getUint32(4);
  if (Number.isSafeInteger(ticks) && (wide || ticks !== 0xffffffff)) return ticks / scale;
}

/** RFC 9559 §5.1.2. The segment may have unknown size. An unknown
 * child size cannot be used to step to a sibling.
 * @param {Read} read @param {number} total */
async function matroskaDuration(read, total) {
  /** @param {number} at @param {number} end @param {boolean} id */
  async function vint(at, end, id) {
    if (at >= end) throw Error('response');
    const first = (await read(at, 1)).getUint8(0);
    const width = Math.clz32(first) - 23;
    if (width > (id ? 4 : 8) || at + width > end) throw Error('response');
    const bytes = await read(at, width);
    const mask = 0xff >>> width;
    let value = id ? first : first & mask, unknown = !id && value === mask;
    for (let i = 1; i < width; i++) {
      const byte = bytes.getUint8(i);
      unknown &&= byte === 0xff;
      value = value * 256 + byte;
    }
    return { value, unknown, next: at + width };
  }
  /** @param {number} at @param {number} end */
  async function element(at, end) {
    const id = await vint(at, end, true), size = await vint(id.next, end, false);
    if (size.unknown && id.value !== 0x18538067) throw Error('response');
    const next = size.unknown ? end : size.next + size.value;
    if (!Number.isSafeInteger(next) || next > end) throw Error('response');
    return { id: id.value, start: size.next, end: next, length: next - size.next };
  }
  /** @param {number} at @param {number} end @param {number} id */
  async function find(at, end, id) {
    for (let count = 0; count < 64 && at < end; count++) {
      const row = await element(at, end);
      if (row.id === id) return row;
      at = row.end;
    }
  }
  const header = await element(0, total);
  const doc = await find(header.start, header.end, 0x4282);
  if (!doc || ![4, 8].includes(doc.length)) return;
  const name = await read(doc.start, doc.length);
  if (!['matroska', 'webm'].includes(String.fromCharCode(...new Uint8Array(name.buffer, name.byteOffset, name.byteLength)))) return;
  const segment = await find(header.end, total, 0x18538067);
  if (!segment) return;
  const info = await find(segment.start, segment.end, 0x1549a966);
  if (!info) return;
  let at = info.start, scale, duration;
  for (let count = 0; count < 128 && at < info.end; count++) {
    const row = await element(at, info.end);
    if (row.id === 0x2ad7b1) {
      if (scale !== undefined || row.length < 1 || row.length > 8) return;
      const data = await read(row.start, row.length);
      scale = 0;
      for (let i = 0; i < row.length; i++) scale = scale * 256 + data.getUint8(i);
      if (!Number.isSafeInteger(scale) || !scale) return;
    } else if (row.id === 0x4489) {
      if (duration !== undefined || ![4, 8].includes(row.length)) return;
      const data = await read(row.start, row.length);
      duration = row.length === 4 ? data.getFloat32(0) : data.getFloat64(0);
    }
    at = row.end;
  }
  if (at === info.end && duration !== undefined) return duration * (scale ?? 1000000) / 1e9;
}
