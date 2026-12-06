import { initWasm, PgsParser, VobSubParserLowLevel } from 'libbitsub';

export type BitmapRequest = { file: File } | { index: number };
export type BitmapReply =
  | { type: 'ready'; starts: Float64Array }
  | { type: 'error'; message: string }
  | { type: 'frame'; index: number; end: number; image?: {
    pixels: Uint8ClampedArray<ArrayBuffer>; width: number; height: number;
    x: number; y: number; screenWidth: number; screenHeight: number;
  } };

let parser: PgsParser | VobSubParserLowLevel;

async function load(file: File) {
  await initWasm();
  if (/\.sup$/i.test(file.name)) {
    const pgs = new PgsParser();
    const reader = file.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pgs.feed(value);
      }
      pgs.finishFeed();
    } finally { reader.releaseLock(); }
    return pgs;
  }
  // Matroska extraction requires the assembled container. Match libbitsub's input budget.
  if (file.size > 256 * 1024 * 1024) throw Error('The VobSub container exceeds 256 MiB.');
  const vob = new VobSubParserLowLevel();
  vob.loadFromMks(new Uint8Array(await file.arrayBuffer()));
  return vob;
}

self.onmessage = async ({ data }: MessageEvent<BitmapRequest>) => {
  try {
    if ('file' in data) {
      parser = await load(data.file);
      if (!parser.count) throw Error('The bitmap subtitle file contains no cues.');
      self.postMessage({ type: 'ready', starts: parser.getTimestamps() } satisfies BitmapReply);
      return;
    }
    const { index } = data;
    const end = parser.getCueMetadata(index)?.endTime ?? 0;
    const frame = parser.renderFrameDataAtIndex(index, { crop: 'bounds' });
    const image = frame?.bounds ? { pixels: frame.imageData.data, width: frame.imageData.width, height: frame.imageData.height,
      x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight } : undefined;
    self.postMessage({ type: 'frame', index, end, image } satisfies BitmapReply, { transfer: image ? [image.pixels.buffer] : [] });
  } catch (reason) {
    self.postMessage({ type: 'error', message: reason instanceof Error ? reason.message : String(reason) } satisfies BitmapReply);
  }
};
