import { initWasm, PgsParser, VobSubParserLowLevel } from 'libbitsub';
import { BitmapTimeline, pgsDisplay, vobSubPacket, type BitmapUpdate } from './embedded-bitmap.ts';
import { readRemoteSubtitle } from './remote-subtitle.ts';
import { maxVobSubBytes, vobSubTiming } from './vobsub-index.ts';

export interface BitmapRemote { url: string; format: 'sup' | 'mks' }
export type BitmapRequest = { file: File; vobSubData?: File } | { remote: BitmapRemote } | { index: number }
  | { embedded: true } | { update: BitmapUpdate; position: number };
export type BitmapReply =
  | { type: 'ready'; starts: Float64Array; file?: File }
  | { type: 'error'; message: string }
  | { type: 'frame'; index: number; end: number; image?: {
    pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number;
    x: number; y: number; screenWidth: number; screenHeight: number;
  } };

let parser: PgsParser | VobSubParserLowLevel;
let timeOrigin = 0;
let timeline: BitmapTimeline | undefined, generation = -1;

function embeddedFrame(track: BitmapTimeline, index: number) {
  const { displays } = track, cue = displays[index];
  if (!cue || cue.clear) return { frame: undefined, end: 0 };
  const next = displays[index + 1]?.time ?? Infinity;
  const end = cue.duration ? Math.min(cue.time + cue.duration, next) : next;
  if (track.format === 'vobsub') {
    const dvd = new VobSubParserLowLevel();
    try {
      dvd.loadFromMks(vobSubPacket(track.header, cue));
      const metadata = dvd.getCueMetadata(0);
      const frame = dvd.renderFrameDataAtIndex(0, { crop: 'bounds' });
      if (!metadata || !frame && dvd.getLastRenderIssue()) throw Error('Invalid DVD subtitle packet');
      return { frame, end: !cue.duration && metadata.endTime > 0 ? Math.min(end, cue.time + metadata.endTime) : end };
    } finally { dvd.dispose(); }
  }
  // An epoch starts a fresh object and palette cache. Replay its compressed
  // display sets only, never raw video or previously rendered RGBA frames.
  let first = index;
  while (first && !displays[first]!.epoch) first--;
  const pgs = new PgsParser();
  try {
    for (let i = first; i <= index; i++) pgs.feed(pgsDisplay(displays[i]!, displays[first]!.time));
    pgs.finishFeed();
    if (!pgs.count) throw Error('Invalid PGS display');
    const frame = pgs.renderFrameDataAtIndex(pgs.count - 1, { crop: 'bounds' });
    if (!frame && pgs.getLastRenderIssue() && displays[first]!.epoch) throw Error('Invalid PGS composition');
    return { frame, end };
  } finally { pgs.dispose(); }
}

function fileFrame(index: number) {
  const end = (parser.getCueMetadata(index)?.endTime ?? 0) + timeOrigin;
  const frame = parser.renderFrameDataAtIndex(index, { crop: 'bounds' });
  const issue = !frame && parser instanceof VobSubParserLowLevel && parser.getLastRenderIssue();
  if (issue) throw Error(issue);
  return { frame, end };
}

async function load(file: File, vobSubData?: File) {
  timeOrigin = 0;
  await initWasm();
  if (/\.sup$/i.test(file.name)) {
    if (file.size > maxVobSubBytes) throw Error('The PGS subtitle input exceeds 256 MiB.');
    const pgs = new PgsParser();
    const reader = file.stream().getReader();
    let readBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        readBytes += value.byteLength;
        if (readBytes > maxVobSubBytes) throw Error('The PGS subtitle input exceeds 256 MiB.');
        pgs.feed(value);
      }
      pgs.finishFeed();
    } finally { reader.releaseLock(); }
    return pgs;
  }
  if (file.size > maxVobSubBytes - (vobSubData?.size ?? 0)) throw Error('The VobSub input exceeds 256 MiB.');
  const vob = new VobSubParserLowLevel();
  if (vobSubData) {
    const index = vobSubTiming(await file.text());
    vob.loadFromData(index.text, new Uint8Array(await vobSubData.arrayBuffer()));
    timeOrigin = index.origin;
  }
  else vob.loadFromMks(new Uint8Array(await file.arrayBuffer()));
  return vob;
}

// A selected bitmap track owns this worker, its parser and its fetch. The
// player terminates all three together on a track switch or playback exit.
async function loadRemote({ url, format }: BitmapRemote) {
  const signal = new AbortController().signal;
  await initWasm();
  if (format === 'mks') {
    const file = await readRemoteSubtitle(url, format, signal);
    parser = await load(file);
    return file;
  }
  const pgs = new PgsParser();
  parser = pgs;
  let published = 0, last = 0;
  const file = await readRemoteSubtitle(url, format, signal, block => {
    pgs.feed(block);
    const now = performance.now();
    if (pgs.count > published && (!published || now - last >= 100)) {
      self.postMessage({ type: 'ready', starts: pgs.getTimestamps() } satisfies BitmapReply);
      published = pgs.count;
      last = now;
    }
  });
  pgs.finishFeed();
  return file;
}

self.onmessage = async ({ data }: MessageEvent<BitmapRequest>) => {
  try {
    if ('embedded' in data) {
      await initWasm();
      self.postMessage({ type: 'ready', starts: new Float64Array() } satisfies BitmapReply);
      return;
    }
    if ('update' in data) {
      if (!timeline || generation !== data.update.generation) {
        timeline = new BitmapTimeline(data.update);
        generation = data.update.generation;
      }
      const starts = timeline.push(data.update, data.position);
      self.postMessage({ type: 'ready', starts } satisfies BitmapReply, { transfer: [starts.buffer] });
      return;
    }
    if (!('index' in data)) {
      let file: File | undefined;
      if ('remote' in data) file = await loadRemote(data.remote);
      else parser = await load(data.file, data.vobSubData);
      if (!parser.count) throw Error('The bitmap subtitle file contains no cues.');
      const times = parser.getTimestamps();
      self.postMessage({ type: 'ready', starts: timeOrigin ? times.map(time => time + timeOrigin) : times, file } satisfies BitmapReply);
      return;
    }
    const { index } = data;
    const { frame, end } = timeline ? embeddedFrame(timeline, index) : fileFrame(index);
    const image = frame?.bounds ? { pixels: frame.imageData.data, width: frame.imageData.width, height: frame.imageData.height,
      x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight } : undefined;
    self.postMessage({ type: 'frame', index, end, image } satisfies BitmapReply, { transfer: image ? [image.pixels.buffer] : [] });
  } catch (reason) {
    self.postMessage({ type: 'error', message: reason instanceof Error ? reason.message : String(reason) } satisfies BitmapReply);
  }
};
