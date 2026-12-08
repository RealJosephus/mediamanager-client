import { initWasm, PgsParser, VobSubParserLowLevel } from 'libbitsub';
import { maxVobSubBytes, vobSubTiming } from './vobsub-index.ts';

export type BitmapRequest = { file: File; vobSubData?: File } | { index: number };
export type BitmapReply =
  | { type: 'ready'; starts: Float64Array }
  | { type: 'error'; message: string }
  | { type: 'frame'; index: number; end: number; image?: {
    pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number;
    x: number; y: number; screenWidth: number; screenHeight: number;
  } };

let parser: PgsParser | VobSubParserLowLevel;
let timeOrigin = 0;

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

self.onmessage = async ({ data }: MessageEvent<BitmapRequest>) => {
  try {
    if ('file' in data) {
      parser = await load(data.file, data.vobSubData);
      if (!parser.count) throw Error('The bitmap subtitle file contains no cues.');
      const times = parser.getTimestamps();
      self.postMessage({ type: 'ready', starts: timeOrigin ? times.map(time => time + timeOrigin) : times } satisfies BitmapReply);
      return;
    }
    const { index } = data;
    const end = (parser.getCueMetadata(index)?.endTime ?? 0) + timeOrigin;
    const frame = parser.renderFrameDataAtIndex(index, { crop: 'bounds' });
    const issue = !frame && parser instanceof VobSubParserLowLevel && parser.getLastRenderIssue();
    if (issue) throw Error(issue);
    const image = frame?.bounds ? { pixels: frame.imageData.data, width: frame.imageData.width, height: frame.imageData.height,
      x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight } : undefined;
    self.postMessage({ type: 'frame', index, end, image } satisfies BitmapReply, { transfer: image ? [image.pixels.buffer] : [] });
  } catch (reason) {
    self.postMessage({ type: 'error', message: reason instanceof Error ? reason.message : String(reason) } satisfies BitmapReply);
  }
};
