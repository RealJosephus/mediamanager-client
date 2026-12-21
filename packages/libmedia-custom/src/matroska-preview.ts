import { readMatroskaRange } from './cluster-window.ts';
import { createCuesThumbnailScheduler, matroskaCuePacket, type MatroskaCueEntry, type TrackClock } from './matroska-cues.ts';

export interface MatroskaPreviewIndex {
  trackNumber: number;
  timestampScaleNs: number;
  fileSize: number;
  cues: readonly MatroskaCueEntry[];
  config: VideoDecoderConfig;
}

export interface MatroskaPreviewSource {
  index: MatroskaPreviewIndex;
  trackClock?(track: number): TrackClock | undefined;
  url: string;
  signal: AbortSignal;
  bufferedRange?(start: number, end: number): Uint8Array<ArrayBuffer> | undefined;
  previewRange?(start: number, end: number, signal: AbortSignal): Promise<{ status: number; bytes: Uint8Array<ArrayBuffer> }>;
  bufferedCue(seconds: number, clusterOffset: number, length: number):
    Promise<{ packet: Uint8Array<ArrayBuffer> } | { cluster: Uint8Array<ArrayBuffer> } | 'buffered' | undefined>;
}

async function decodeKeyframe(config: VideoDecoderConfig, data: Uint8Array<ArrayBuffer>, seconds: number, signal: AbortSignal) {
  signal.throwIfAborted();
  let picture: VideoFrame | undefined;
  const decoder = new VideoDecoder({
    output(frame) { if (picture || signal.aborted) frame.close(); else picture = frame; },
    error() { /* flush() rejects if decoding fails. */ },
  });
  const close = () => { if (decoder.state !== 'closed') decoder.close(); };
  signal.addEventListener('abort', close, { once: true });
  try {
    decoder.configure(config);
    decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: Math.round(seconds * 1e6), data }));
    await decoder.flush();
    signal.throwIfAborted();
    if (!picture?.displayWidth || !picture.displayHeight) return null;
    const scale = Math.min(1, 160 / picture.displayWidth, 90 / picture.displayHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(picture.displayWidth * scale));
    canvas.height = Math.max(1, Math.round(picture.displayHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return null;
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.75);
  } finally {
    signal.removeEventListener('abort', close);
    picture?.close();
    close();
  }
}

export function watchMatroskaPreviews(source: MatroskaPreviewSource, isBuffered: (seconds: number) => boolean,
  onFrame: (targetSeconds: number, url: string) => void) {
  const { index } = source;
  const clock = source.trackClock?.(index.trackNumber);
  let supported: Promise<boolean> | undefined;
  async function readRange(start: number, end: number, signal: AbortSignal) {
    if (source.previewRange) return source.previewRange(start, end, signal);
    const response = await fetch(source.url, {
      headers: { Range: 'bytes=' + start + '-' + end },
      credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    });
    const { bytes } = await readMatroskaRange(response, start, end, { size: index.fileSize });
    return { status: response.status, bytes };
  }
  const scheduler = createCuesThumbnailScheduler<string>({
    cues: index.cues, fileSize: index.fileSize, isBuffered,
    async readBuffered(range, signal) {
      supported ??= VideoDecoder.isConfigSupported(index.config).then(result => result.supported === true, () => false);
      if (!await supported || signal.aborted) return null;
      const local = await source.bufferedCue(range.timeSeconds, range.start, range.end - range.start + 1);
      if (signal.aborted) return null;
      if (local && local !== 'buffered') {
        const packet = 'packet' in local ? local.packet
          : matroskaCuePacket(local.cluster, range, index.trackNumber, index.timestampScaleNs, clock);
        if (packet) return decodeKeyframe(index.config, packet, range.timeSeconds, signal);
      }
      // The demuxer's read-ahead may end inside the block. The playback
      // loader can already hold the complete Cluster in its window cache.
      const bytes = source.bufferedRange?.(range.start, range.end);
      if (!bytes) return local ? null : undefined;
      const packet = matroskaCuePacket(bytes, range, index.trackNumber, index.timestampScaleNs, clock);
      return packet ? decodeKeyframe(index.config, packet, range.timeSeconds, signal) : null;
    },
    async fetchRange(range, signal) {
      const { start, end } = range;
      const { status, bytes } = await readRange(start, end, signal);
      signal.throwIfAborted();
      const packet = matroskaCuePacket(bytes, range, index.trackNumber, index.timestampScaleNs, clock);
      const frame = packet ? await decodeKeyframe(index.config, packet, range.timeSeconds, signal) : null;
      return { status, frame };
    },
    onFrame: (_, url, seconds) => onFrame(seconds, url),
  });
  source.signal.addEventListener('abort', scheduler.close, { once: true });
  if (source.signal.aborted) scheduler.close();
  return {
    hover: scheduler.hover,
    cancel: scheduler.cancel,
    close() {
      source.signal.removeEventListener('abort', scheduler.close);
      scheduler.close();
    },
  };
}
