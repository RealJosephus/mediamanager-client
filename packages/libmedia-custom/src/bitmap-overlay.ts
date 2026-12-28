import { subtitleFrameClock, type PublishInk, type SubtitleInk } from './subtitle-ink.ts';
import type { BitmapRemote, BitmapReply, BitmapRequest } from './bitmap-subtitle-worker.ts';
import type { ReadBitmaps } from './embedded-bitmap.ts';

export type { ReadBitmaps };
declare const __MM_ENGINE_PATH__: string;
type Options = ({ file: File; mksTrack?: number; vobSubData?: File; remote?: never; read?: never }
  | { file?: never; mksTrack?: never; vobSubData?: never; remote: BitmapRemote; read?: never }
  | { file?: never; mksTrack?: never; vobSubData?: never; remote?: never; read: ReadBitmaps }) & {
  container: HTMLElement;
  video?: HTMLVideoElement;
  frame(): { time: number; width: number; height: number };
  signal: AbortSignal;
  onError(message: string): void;
  onComplete?(file: File): void;
  onInk?: PublishInk;
};

function cueAt(starts: Float64Array, milliseconds: number) {
  let low = 0, high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= milliseconds) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Own one parser worker for the selected file. Transfer cropped pixels only when the cue changes. */
export async function createBitmapOverlay({ file, mksTrack, vobSubData, remote, read, container, video, frame, signal, onError, onComplete, onInk }: Options) {
  signal.throwIfAborted();
  const layer = container.ownerDocument.createElement('div'), canvas = container.ownerDocument.createElement('canvas');
  layer.className = 'bitmap-subtitles';
  layer.setAttribute('aria-hidden', 'true');
  canvas.hidden = true;
  layer.append(canvas);
  const context = canvas.getContext('2d');
  if (!context) throw Error('The bitmap subtitle canvas is unavailable.');
  const worker = new Worker(new URL('./bitmap-subtitle-worker.ts', import.meta.url), { type: 'module' });
  let ink: SubtitleInk | undefined, sent: SubtitleInk | undefined;
  let previous: SubtitleInk | undefined, cueStart = 0, previousEnd = 0;
  let placement: { x: number; y: number; screenWidth: number; screenHeight: number } | undefined;
  function publish(value?: SubtitleInk) {
    if (sent !== value) { sent = value; onInk?.(value); }
  }
  let starts: Float64Array | undefined;
  let renderedIndex = -1, cueEnd = 0, hasPixels = false, inFlight = false, delayMs = 0;
  let pendingIndex: Float64Array | undefined;
  let generation = -1, indexing = false;
  let flashPhase: number | undefined, animatedUntil: number | undefined, paintedAt: number | undefined;
  let held = false, awaitingClock = false;
  let boxWidth = container.clientWidth, boxHeight = container.clientHeight, lastWidth = 0, lastHeight = 0;
  const animation = subtitleFrameClock(container);
  let videoCallback: number | undefined, closed = false, cancelLoad: (() => void) | undefined;
  const resize = new ResizeObserver(([entry]) => {
    if (!entry || closed) return;
    boxWidth = entry.contentRect.width; boxHeight = entry.contentRect.height;
    update();
  });
  function update(presented?: number) {
    if (!starts || closed || held || awaitingClock) return;
    const picture = video ? { time: video.currentTime, width: video.videoWidth, height: video.videoHeight } : frame();
    const time = (presented ?? picture.time) * 1000 - delayMs, index = cueAt(starts, time);
    const extent = boxHeight * (container.hasAttribute('data-subtitle-band') ? 0.75 : 1);
    const scale = picture.width && picture.height ? Math.min(boxWidth / picture.width, extent / picture.height) : 0;
    const width = picture.width * scale, height = picture.height * scale;
    if (width !== lastWidth || height !== lastHeight) {
      layer.style.width = width + 'px'; layer.style.height = height + 'px';
      lastWidth = width; lastHeight = height;
    }
    // Both indexes are -1 when a replay has invalidated a painted cue and
    // the replacement timeline has no display at this clock yet. Matching
    // sentinels must not make the old pixels visible for a frame.
    const live = scale > 0 && !video?.seeking && index >= 0 && index === renderedIndex;
    const hidden = !live || !hasPixels || time >= cueEnd;
    if (canvas.hidden !== hidden) canvas.hidden = hidden;
    if (live && hidden && !previous && placement && ink?.flags === 8 && cueEnd <= time && time - cueEnd < 350) {
      // The canvas is display:none after its explicit end. Measure against
      // the original picture plane instead of reading a zero-sized rectangle.
      const { x, y, screenWidth, screenHeight } = placement;
      const rects = ink.rects.map((v, i) => v + (i % 2 ? y : x));
      previousEnd = cueEnd;
      previous = { ...ink, element: layer, width: screenWidth, height: screenHeight, rects };
    }
    const history = previous;
    const end = previous ? previousEnd : cueEnd;
    if (live && hidden && history?.flags === 8 && end <= time && time - end < 350) {
      if (!sent || sent.ended !== end + delayMs || sent.rects !== history.rects) {
        publish({ ...history, ended: end + delayMs });
      }
    } else publish(hidden || !ink?.rects.length ? undefined : ink);
    const phase = index < 0 ? 0 : Math.floor((time - starts[index]!) / 500) & 1;
    const start = starts[index] ?? 0;
    const paintTime = start + Math.floor((time - start) * 30 / 1000) * (1000 / 30);
    const moving = animatedUntil !== undefined && paintedAt !== undefined &&
      Math.min(animatedUntil, paintTime) !== Math.min(animatedUntil, paintedAt);
    if (index >= 0 && (index !== renderedIndex || moving || flashPhase !== undefined && phase !== flashPhase) && !inFlight && !indexing) {
      inFlight = true;
      pendingIndex = starts;
      worker.postMessage({ index, phase, time: paintTime } satisfies BitmapRequest);
    }
  }
  const sync = () => update();
  const band = new MutationObserver(sync);
  const events = ['loadeddata', 'seeked', 'seeking', 'pause', 'resize'];
  function tick() {
    if (closed) return;
    if (read) {
      // The drawing clock can be paused while a newly sought packet is
      // still in flight. Limit the worker queue to one update at a time.
      if (!indexing && !held) {
        const batch = read(generation);
        awaitingClock = false;
        if (batch) {
          if (batch.generation !== generation) {
            generation = batch.generation;
            starts = new Float64Array();
            renderedIndex = -1;
            hasPixels = false;
            canvas.hidden = true;
            ink = previous = undefined;
            publish();
          }
          indexing = true;
          const position = (video?.currentTime ?? frame().time) * 1000 - delayMs;
          const buffers = batch.packets.map(packet => packet.data.buffer);
          if (batch.header) buffers.push(batch.header.buffer);
          worker.postMessage({ update: batch, position } satisfies BitmapRequest, buffers);
        }
      }
      update();
      animation.request(tick);
    } else if (video?.requestVideoFrameCallback) {
      videoCallback = video.requestVideoFrameCallback((_, metadata) => { update(metadata.mediaTime); tick(); });
    } else animation.request(() => { update(); tick(); });
  }
  function destroy() {
    if (closed) return;
    closed = true;
    cancelLoad?.();
    signal.removeEventListener('abort', destroy);
    for (const event of events) video?.removeEventListener(event, sync);
    if (videoCallback !== undefined) video?.cancelVideoFrameCallback(videoCallback);
    animation.destroy();
    publish();
    band.disconnect(); resize.disconnect(); worker.terminate(); layer.remove();
  }
  signal.addEventListener('abort', destroy, { once: true });
  try {
    starts = await new Promise<Float64Array>((resolve, reject) => {
      cancelLoad = () => reject(signal.reason);
      worker.onerror = event => { event.preventDefault(); reject(Error(event.message)); };
      worker.onmessage = ({ data }: MessageEvent<BitmapReply>) => {
        if (data.type === 'ready') {
          if (data.file && !closed) onComplete?.(data.file);
          resolve(data.starts);
        }
        if (data.type === 'error') reject(Error(data.message));
      };
      const base = new URL(typeof __MM_ENGINE_PATH__ === 'string' ? __MM_ENGINE_PATH__ : './', document.baseURI);
      const pgsModule = new URL('avplayer/pgs.js', base).href;
      const request: BitmapRequest = read ? { embedded: true, pgsModule } : remote ? { remote, pgsModule }
        : { file, mksTrack, vobSubData, pgsModule };
      worker.postMessage(request);
    });
    cancelLoad = undefined;
    signal.throwIfAborted();
    const fail = (message: string) => {
      if (closed) return;
      destroy();
      onError(message);
    };
    worker.onerror = event => { event.preventDefault(); fail(event.message); };
    worker.onmessage = ({ data }: MessageEvent<BitmapReply>) => {
      if (closed) return;
      if (data.type === 'error') { fail(data.message); return; }
      if (data.type === 'ready') {
        indexing = false;
        if (data.file) onComplete?.(data.file);
        // Another language or a repeated header may contribute no display.
        // Keep the frame (and pending paints) until its pixels actually change.
        if (data.unchangedBefore !== Infinity || starts?.length !== data.starts.length) {
          if (data.unchangedBefore !== undefined) {
            const start = starts?.[renderedIndex];
            if (start === undefined || start !== data.starts[renderedIndex] || start >= data.unchangedBefore) renderedIndex = -1;
            // A future display can shorten a cue, but must never extend
            // a duration carried by the container or the subtitle itself.
            else cueEnd = Math.min(cueEnd, data.starts[renderedIndex + 1] ?? Infinity);
          } else if (renderedIndex === (starts?.length ?? 0) - 1 || starts?.[renderedIndex] !== data.starts[renderedIndex]) {
            // A newly received clear composition can shorten the last cue.
            renderedIndex = -1;
          }
          starts = data.starts;
        }
        update();
        return;
      }
      inFlight = false;
      if (pendingIndex !== starts) { update(); return; }
      renderedIndex = data.index;
      flashPhase = data.phase;
      animatedUntil = data.animatedUntil;
      paintedAt = data.paintedAt;
      cueEnd = data.end;
      ink = previous = undefined;
      const image = data.image;
      placement = image && { x: image.x, y: image.y, screenWidth: image.screenWidth, screenHeight: image.screenHeight };
      hasPixels = !!image?.rects.length;
      const history = data.history;
      if (history) {
        previousEnd = history.end;
        previous = { element: layer, width: history.width, height: history.height, rects: history.rects,
          cueId: history.start + 1, flags: 8, started: history.start + delayMs };
      }
      if (image && Number.isFinite(image.screenWidth) && Number.isFinite(image.screenHeight) && image.screenWidth > 0 && image.screenHeight > 0 && image.width > 0 && image.height > 0) {
        try {
          canvas.width = image.width; canvas.height = image.height;
          context.putImageData(new ImageData(image.pixels, image.width, image.height), 0, 0);
        } catch (error) { fail(error instanceof Error ? error.message : String(error)); return; }
        cueStart = starts?.[renderedIndex] ?? renderedIndex;
        const dialogue = !data.anchored && image.height <= image.screenHeight / 3 && image.y + image.height / 2 >= image.screenHeight / 2;
        ink = { element: canvas, width: image.width, height: image.height, rects: image.rects,
          cueId: cueStart + 1, started: cueStart + delayMs, flags: dialogue ? 8 : 1,
          reserveHeight: dialogue ? image.reserveHeight : 0 };
        canvas.style.left = 100 * image.x / image.screenWidth + '%';
        canvas.style.top = 100 * image.y / image.screenHeight + '%';
        canvas.style.width = 100 * image.width / image.screenWidth + '%';
        canvas.style.height = 100 * image.height / image.screenHeight + '%';
      } else {
        hasPixels = false;
      }
      update();
    };
    container.append(layer);
    resize.observe(container);
    band.observe(container, { attributes: true, attributeFilter: ['data-subtitle-band'] });
    for (const event of events) video?.addEventListener(event, sync);
    update(); tick();
    return { destroy, hold(active: boolean) {
      held = active;
      if (active) {
        canvas.hidden = true;
        publish();
      } else {
        // First poll the engine for a new generation. A reply still in
        // flight from before the seek must never uncover the old pixels.
        awaitingClock = !!read;
        update();
      }
    }, delay(milliseconds: number) {
      delayMs = milliseconds;
      if (ink) ink = { ...ink, started: cueStart + delayMs };
      update();
    } };
  } catch (error) { destroy(); throw error; }
}
