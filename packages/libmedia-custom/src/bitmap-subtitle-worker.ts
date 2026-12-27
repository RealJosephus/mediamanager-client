import { matroskaBitmapTimeline } from './matroska-subtitles.ts';
import { xsubFrame } from './xsub.ts';
import { bitmapInk } from './subtitle-ink.ts';
import { initWasm, DvbParser, PgsParser, VobSubParserLowLevel } from 'libbitsub';
import { BitmapTimeline, dvbDisplay, pgsDisplay, vobSubPacket, type BitmapUpdate } from './embedded-bitmap.ts';
import { readRemoteSubtitle } from './remote-subtitle.ts';
import { maxVobSubBytes, vobSubTiming } from './vobsub-index.ts';

export interface BitmapRemote { url: string; format: 'sup' | 'mks' }
export type BitmapRequest = { file: File; mksTrack?: number; vobSubData?: File } | { remote: BitmapRemote } | { index: number }
  | { embedded: true } | { update: BitmapUpdate; position: number };
export type BitmapReply =
  | { type: 'ready'; starts: Float64Array; file?: File }
  | { type: 'error'; message: string }
  | { type: 'frame'; index: number; end: number; image?: {
    rects: Int32Array<ArrayBuffer>; reserveHeight: number;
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
  if (track.format === 'xsub') return { frame: xsubFrame(track.header, cue.data), end };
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
  if (track.format === 'dvb') {
    const dvb = new DvbParser(), origin = displays[first]!.time;
    try {
      for (let i = first; i <= index; i++) dvb.feed(dvbDisplay(displays[i]!, origin));
      dvb.finishFeed();
      if (!dvb.count) return { frame: undefined, end: 0 };
      const last = dvb.count - 1, metadata = dvb.getCueMetadata(last);
      // A clear page need not produce a renderable object.
      if (metadata && metadata.startTime + origin < cue.time - 1) return { frame: undefined, end: 0 };
      const frame = dvb.renderFrameDataAtIndex(last, { crop: 'bounds' });
      if (!frame && dvb.getLastRenderIssue() && displays[first]!.epoch) throw Error('Invalid DVB composition');
      return { frame, end: metadata && metadata.endTime > metadata.startTime ? Math.min(end, origin + metadata.endTime) : end };
    } finally { dvb.dispose(); }
  }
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

// Preflight only adjacent display sets. Never advance the consumer or make
// the current frame depend on the success of a speculative decode.
function reserveHeight(index: number, height: number, screenHeight: number) {
  const start = (i: number) => timeline ? timeline.displays[i]?.time : i < parser.count ? parser.getCueMetadata(i)?.startTime : undefined;
  const time = start(index);
  if (time === undefined) return height;
  let previous = time;
  for (let i = index + 1; i <= index + 4; i++) {
    const next = start(i);
    if (next === undefined || next - time > 3000) break;
    if (timeline?.displays[i - 1]?.clear && next - previous > 350) break;
    previous = next;
    try {
      if (!timeline) {
        const nextCue = parser.getCueMetadata(i);
        if (nextCue?.bounds && nextCue.screenHeight === screenHeight && nextCue.bounds.height < screenHeight / 3)
          height = Math.max(height, nextCue.bounds.height);
        continue;
      }
      const { frame } = embeddedFrame(timeline, i);
      if (frame?.bounds && frame.screenHeight === screenHeight && frame.imageData.height < screenHeight / 3)
        height = Math.max(height, frame.imageData.height);
    } catch { break; }
  }
  return height;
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
  else throw Error('Missing VobSub data file');
  return vob;
}

// A selected bitmap track owns this worker, its parser and its fetch. The
// player terminates all three together on a track switch or playback exit.
async function loadRemote({ url, format }: BitmapRemote) {
  const signal = new AbortController().signal;
  await initWasm();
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
      if ('remote' in data && data.remote.format === 'mks') {
        file = await readRemoteSubtitle(data.remote.url, 'mks', new AbortController().signal);
      } else if ('remote' in data) file = await loadRemote(data.remote);
      const local = 'file' in data ? data.file : undefined;
      const sidecar = local ?? file;
      if (sidecar && /\.mks$/i.test(sidecar.name)) {
        if (sidecar.size > maxVobSubBytes) throw Error('Matroska subtitle too large');
        const result = await matroskaBitmapTimeline(new Uint8Array(await sidecar.arrayBuffer()),
          'mksTrack' in data ? data.mksTrack : undefined);
        timeline = result.timeline;
        self.postMessage({ type: 'ready', starts: result.starts, file } satisfies BitmapReply);
        return;
      }
      if ('file' in data) parser = await load(data.file, data.vobSubData);
      if (!parser.count) throw Error('The bitmap subtitle file contains no cues.');
      const times = parser.getTimestamps();
      self.postMessage({ type: 'ready', starts: timeOrigin ? times.map(time => time + timeOrigin) : times, file } satisfies BitmapReply);
      return;
    }
    const { index } = data;
    const { frame, end } = timeline ? embeddedFrame(timeline, index) : fileFrame(index);
    const image = frame?.bounds ? {
      rects: bitmapInk(frame.imageData.data, frame.imageData.width, frame.imageData.height),
      reserveHeight: reserveHeight(index, frame.imageData.height, frame.screenHeight),
      pixels: frame.imageData.data, width: frame.imageData.width, height: frame.imageData.height,
      x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight } : undefined;
    self.postMessage({ type: 'frame', index, end, image } satisfies BitmapReply, { transfer: image ? [image.pixels.buffer, image.rects.buffer] : [] });
  } catch (reason) {
    self.postMessage({ type: 'error', message: reason instanceof Error ? reason.message : String(reason) } satisfies BitmapReply);
  }
};
