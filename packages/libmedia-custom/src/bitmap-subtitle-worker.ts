import { matroskaBitmapTimeline } from './matroska-subtitles.ts';
import { xsubFrame } from './xsub.ts';
import { bitmapInk } from './subtitle-ink.ts';
import { initWasm, DvbParser, VobSubParserLowLevel } from 'libbitsub';
import { SupTimeline } from './sup-timeline.ts';
import { BitmapTimeline, dvbDisplay, vobSubPacket, type BitmapUpdate } from './embedded-bitmap.ts';
import { readRemoteSubtitle } from './remote-subtitle.ts';
import type { RangeHeaders } from '@mediamanager/host-core/media-range';
import { maxVobSubBytes, vobSubTiming } from './vobsub-index.ts';
import type { BroadcastTrack } from './broadcast-subtitle.ts';

export interface BitmapRemote { url: string; format: 'sup' | 'mks'; rangeHeaders?: RangeHeaders }
export type BitmapRequest = (({ file: File; mksTrack?: number; vobSubData?: File } | { remote: BitmapRemote }
  | { embedded: true }) & { pgsModule: string }) | { index: number; phase?: number; time?: number } | { update: BitmapUpdate; position: number };
interface HistoryMask {
  width: number; height: number; start: number; end: number;
  rects: Int32Array<ArrayBuffer>;
}
export type BitmapReply =
  | { type: 'ready'; starts: Float64Array; file?: File; unchangedBefore?: number }
  | { type: 'error'; message: string }
  | { type: 'frame'; index: number; end: number; phase?: number; history?: HistoryMask;
    animatedUntil?: number; paintedAt?: number; anchored?: boolean; image?: {
    rects: Int32Array<ArrayBuffer>; reserveHeight: number;
    pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number;
    x: number; y: number; screenWidth: number; screenHeight: number;
  } };

interface PgsFrame {
  bounds: true; imageData: ImageData; offsetX: number; offsetY: number; screenWidth: number; screenHeight: number;
}
type DecodePgs = (displays: BitmapTimeline['displays'], first: number, index: number) => PgsFrame | undefined;
let pgsModule: string, decodePgs: DecodePgs;
let parser: DvbParser | VobSubParserLowLevel;
let timeOrigin = 0;
let timeline: BitmapTimeline | undefined, generation = -1;
let broadcast: BroadcastTrack | undefined;

async function prepare(format: BitmapUpdate['format']) {
  if (format === 'pgs') {
    // The host supplies the exact engine revision used by this player.
    // Sidecars and in-band displays share its object, palette and crop rules.
    const module = await import(/* @vite-ignore */ pgsModule);
    if (typeof module.decodePgs !== 'function') throw Error('PGS decoder unavailable');
    decodePgs = module.decodePgs;
  } else if (format !== 'xsub') await initWasm();
}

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
  return { frame: decodePgs(displays, first, index), end };
}

function fileFrame(index: number) {
  const end = (parser.getCueMetadata(index)?.endTime ?? 0) + timeOrigin;
  const frame = parser.renderFrameDataAtIndex(index, { crop: 'bounds' });
  const issue = !frame && parser.getLastRenderIssue();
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

async function precedingDisplay(index: number): Promise<HistoryMask | undefined> {
  if (index <= 0) return;
  const at = (i: number) => broadcast ? broadcast.time(i) : timeline ? timeline.displays[i]?.time : parser.getCueMetadata(i)?.startTime;
  const time = at(index), start = at(index - 1);
  if (start === undefined || time === undefined) return;
  try {
    const { frame, end } = broadcast ? await broadcast.display(index - 1, 0)
      : timeline ? embeddedFrame(timeline, index - 1) : fileFrame(index - 1);
    if (!frame?.bounds || end < time - 350 || frame.imageData.height > frame.screenHeight / 3 ||
        frame.offsetY + frame.imageData.height / 2 < frame.screenHeight / 2) return;
    const rects = bitmapInk(frame.imageData.data, frame.imageData.width, frame.imageData.height);
    for (let i = 0; i < rects.length; i += 4) {
      rects[i] = rects[i]! + frame.offsetX;
      rects[i + 1] = rects[i + 1]! + frame.offsetY;
      rects[i + 2] = rects[i + 2]! + frame.offsetX;
      rects[i + 3] = rects[i + 3]! + frame.offsetY;
    }
    const origin = timeline || broadcast ? 0 : timeOrigin;
    return { rects, width: frame.screenWidth, height: frame.screenHeight, start: start + origin,
      end: Math.min(time, end - origin) + origin };
  } catch { return; }
}

async function load(file: File, vobSubData?: File) {
  timeOrigin = 0;
  await initWasm();
  if (/\.(?:dvb|dvbsub)$/i.test(file.name)) {
    if (file.size > maxVobSubBytes) throw Error('The bitmap subtitle input exceeds 256 MiB.');
    // DVB sidecars contain timestamped DV records or concatenated PES.
    // Never assign display times based on file offsets or frame rate.
    const stream = new DvbParser();
    const reader = file.stream().getReader();
    let readBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        readBytes += value.byteLength;
        if (readBytes > maxVobSubBytes) throw Error('The bitmap subtitle input exceeds 256 MiB.');
        stream.feed(value);
      }
      stream.finishFeed();
    } finally { reader.releaseLock(); }
    return stream;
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
async function loadPgs(source: File | BitmapRemote) {
  await prepare('pgs');
  const sup = new SupTimeline();
  timeline = sup.timeline;
  let file: File | undefined;
  if (source instanceof File) {
    if (source.size > maxVobSubBytes) throw Error('The bitmap subtitle input exceeds 256 MiB.');
    const reader = source.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sup.feed(value);
      }
    } finally { reader.releaseLock(); }
  } else {
    let published = 0, last = 0;
    file = await readRemoteSubtitle(source.url, source.format, new AbortController().signal, source.rangeHeaders, block => {
      sup.feed(block);
      const now = performance.now(), count = sup.timeline.displays.length;
      if (count > published && (!published || now - last >= 100)) {
        const starts = sup.timeline.starts();
        self.postMessage({ type: 'ready', starts, unchangedBefore: sup.timeline.takeUnchangedBefore() } satisfies BitmapReply,
          { transfer: [starts.buffer] });
        published = count;
        last = now;
      }
    });
  }
  sup.finish();
  const starts = sup.timeline.starts();
  self.postMessage({ type: 'ready', starts, file, unchangedBefore: sup.timeline.takeUnchangedBefore() } satisfies BitmapReply,
    { transfer: [starts.buffer] });
}

// A frame can be decoding a PNG when the next packet or seek arrives.
// Serialize messages so it cannot read the next generation's canvas.
let pending = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<BitmapRequest>) => {
  // A streaming SUP loader publishes complete displays before the next
  // range arrives. A frame request must never wait for the rest of the file.
  if ('remote' in data && data.remote.format === 'sup') void handle(data);
  else pending = pending.then(() => handle(data));
};

async function handle(data: BitmapRequest) {
  try {
    if ('pgsModule' in data) pgsModule = data.pgsModule;
    if ('embedded' in data) {
      self.postMessage({ type: 'ready', starts: new Float64Array() } satisfies BitmapReply);
      return;
    }
    if ('update' in data) {
      if (data.update.format === 'arib' || data.update.format === 'teletext'
        || data.update.format === 'cea608' || data.update.format === 'cea708') {
        if (!broadcast || generation !== data.update.generation) {
          timeline = undefined;
          if (data.update.format === 'teletext' || data.update.format === 'cea608') {
            const { TeletextTimeline, Cea608Timeline } = await import('./teletext-caption.ts');
            broadcast = data.update.format === 'cea608' ? new Cea608Timeline(data.update.header)
              : new TeletextTimeline(data.update.header, data.update.language);
          } else if (data.update.format === 'cea708') {
            const { Cea708Timeline } = await import('./cea708-caption.ts');
            broadcast = new Cea708Timeline(data.update.header, data.update.language);
          } else {
            const { AribTimeline } = await import('./arib-caption.ts');
            broadcast = new AribTimeline(data.update.header);
          }
          generation = data.update.generation;
        }
        const starts = broadcast.push(data.update, data.position);
        self.postMessage({ type: 'ready', starts, unchangedBefore: broadcast.unchangedBefore } satisfies BitmapReply, { transfer: [starts.buffer] });
        return;
      }
      broadcast = undefined;
      if (!timeline || generation !== data.update.generation) {
        if (timeline?.format !== data.update.format) await prepare(data.update.format);
        timeline = new BitmapTimeline(data.update);
        generation = data.update.generation;
      }
      const starts = timeline.push(data.update, data.position);
      self.postMessage({ type: 'ready', starts, unchangedBefore: timeline.takeUnchangedBefore() } satisfies BitmapReply,
        { transfer: [starts.buffer] });
      return;
    }
    if (!('index' in data)) {
      let file: File | undefined;
      if ('remote' in data && data.remote.format === 'mks') {
        file = await readRemoteSubtitle(data.remote.url, 'mks', new AbortController().signal, data.remote.rangeHeaders);
      } else if ('remote' in data) {
        await loadPgs(data.remote);
        return;
      }
      const local = 'file' in data ? data.file : undefined;
      if (local && /\.sup$/i.test(local.name)) {
        await loadPgs(local);
        return;
      }
      const sidecar = local ?? file;
      if (sidecar && /\.mks$/i.test(sidecar.name)) {
        if (sidecar.size > maxVobSubBytes) throw Error('Matroska subtitle too large');
        const result = await matroskaBitmapTimeline(new Uint8Array(await sidecar.arrayBuffer()),
          'mksTrack' in data ? data.mksTrack : undefined);
        await prepare(result.timeline.format);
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
    const display = broadcast && await broadcast.display(index, data.phase ?? 0, data.time);
    const { frame, end } = display ?? (timeline ? embeddedFrame(timeline, index) : fileFrame(index));
    const image = frame?.bounds ? {
      rects: bitmapInk(frame.imageData.data, frame.imageData.width, frame.imageData.height),
      reserveHeight: display?.reserveHeight ?? reserveHeight(index, frame.imageData.height, frame.screenHeight),
      pixels: frame.imageData.data, width: frame.imageData.width, height: frame.imageData.height,
      x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight } : undefined;
    const history = image?.rects.length ? undefined : await precedingDisplay(index);
    const transfer = image ? [image.pixels.buffer, image.rects.buffer] : [];
    if (history) transfer.push(history.rects.buffer);
    self.postMessage({ type: 'frame', index, end, phase: display?.phase, image, history,
      anchored: display?.anchored, animatedUntil: display?.animatedUntil, paintedAt: data.time } satisfies BitmapReply, { transfer });
  } catch (reason) {
    self.postMessage({ type: 'error', message: reason instanceof Error ? reason.message : String(reason) } satisfies BitmapReply);
  }
}
