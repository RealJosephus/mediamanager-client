import { documentSamples, type ReadDocuments } from './document-samples.ts';
import { documentCueAt, type DocumentSubtitle } from './document-text.ts';
import { bitmapInk, subtitleFrameClock, type PublishInk, type SubtitleInk } from './subtitle-ink.ts';
import { openSami } from './sami.ts';
import { openTtml } from './ttml.ts';

export { inspectSami } from './sami.ts';
export type { ReadDocuments };

interface OverlayOptions {
  container: HTMLElement;
  frame(): { time: number; width: number; height: number };
  video?: HTMLVideoElement;
  language?: string;
  channel?: string;
  signal: AbortSignal;
  onInk: PublishInk;
  onError(): void;
}

function imageInk(image: HTMLImageElement) {
  const canvas = image.ownerDocument.createElement('canvas');
  const w = canvas.width = image.naturalWidth, h = canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context || !w || !h || w * h > 8294400) throw Error('Invalid subtitle bitmap');
  context.drawImage(image, 0, 0);
  return bitmapInk(context.getImageData(0, 0, w, h).data, w, h);
}

const clear = /^(transparent|rgba\([^)]*,\s*0(?:\.0+)?\))$/;

/** Measure text fragments rather than TTML regions. A region can cover the
 * entire picture even when only two glyphs are painted in its corner. */
function measure(root: HTMLElement, masks: WeakMap<Element, Int32Array>, flags: number) {
  const doc = root.ownerDocument, win = doc.defaultView!, range = doc.createRange();
  const box = root.getBoundingClientRect(), rects: number[] = [];
  function record(left: number, top: number, right: number, bottom: number) {
    const x = Math.max(clip.left, left), y = Math.max(clip.top, top);
    const x2 = Math.min(clip.right, right), y2 = Math.min(clip.bottom, bottom);
    if (x2 <= x || y2 <= y || rects.length > 65536 * 4) return;
    rects.push(Math.floor(x - box.left), Math.floor(y - box.top), Math.ceil(x2 - box.left), Math.ceil(y2 - box.top));
  }
  let clip = box;
  function visit(element: Element) {
    const style = win.getComputedStyle(element);
    if (style.display === 'none' || style.opacity === '0') return;
    const visible = style.visibility === 'visible';
    if (visible && style.writingMode.startsWith('vertical-')) flags = (flags & ~8) | 5;
    if (visible && !clear.test(style.backgroundColor)) {
      for (const r of element.getClientRects()) record(r.left, r.top, r.right, r.bottom);
    }
    if (visible && element.localName === 'img') {
      const image = element as HTMLImageElement;
      if (!image.complete || !image.naturalWidth) return;
      const runs = masks.get(image) ?? imageInk(image);
      masks.set(image, runs);
      const r = image.getBoundingClientRect();
      const sx = r.width / image.naturalWidth, sy = r.height / image.naturalHeight;
      for (let i = 0; i < runs.length; i += 4) {
        record(r.left + runs[i]! * sx, r.top + runs[i + 1]! * sy, r.left + runs[i + 2]! * sx, r.top + runs[i + 3]! * sy);
      }
    }
    const prior = clip;
    if (style.overflow === 'hidden' || style.overflow === 'clip') {
      const area = element.getBoundingClientRect();
      const left = Math.max(prior.left, area.left), top = Math.max(prior.top, area.top);
      clip = new DOMRect(left, top, Math.max(0, Math.min(prior.right, area.right) - left),
        Math.max(0, Math.min(prior.bottom, area.bottom) - top));
    }
    for (const child of element.childNodes) {
      if (child.nodeType === 1) visit(child as Element);
      else if (visible && child.nodeType === 3 && child.textContent?.trim() &&
        (!clear.test(style.color) || style.textShadow !== 'none')) {
        range.selectNodeContents(child);
        for (const r of range.getClientRects()) record(r.left, r.top, r.right, r.bottom);
      }
    }
    clip = prior;
  }
  visit(root);
  return { element: root, width: box.width, height: box.height, rects: Int32Array.from(rects), flags };
}

export async function createDocumentOverlay(options: OverlayOptions & (
  { file: File; read?: never; format?: never } | { file?: never; read: ReadDocuments; format: 'tx3g' | 'ttml' }
)) {
  const { file, channel, language, frame, video, container, signal, onError, onInk } = options;
  const sami = !!file && /\.(?:smi|sami)$/i.test(file.name);
  const fixed = file ? await (sami ? openSami(file, signal, channel, language) : openTtml(file, signal)) : undefined;
  const samples = options.read && documentSamples(options.read, signal, update);
  signal.throwIfAborted();
  const root = container.ownerDocument.createElement('div');
  root.className = 'document-subtitles';
  root.dataset.format = options.format ?? (sami ? 'sami' : 'ttml');
  root.dir = 'ltr';
  if (language) root.lang = language;
  const clock = subtitleFrameClock(container);
  const lifetime = new AbortController();
  const masks = new WeakMap<Element, Int32Array>();
  let closed = false, held = false, remeasure = false, delayMs = 0, current = -1;
  let visible: DocumentSubtitle | undefined;
  let previousWidth = 0, previousHeight = 0, ink: SubtitleInk | undefined;
  let boxWidth = container.clientWidth, boxHeight = container.clientHeight;
  const observer = new ResizeObserver(([entry]) => {
    if (!closed && entry) {
      boxWidth = entry.contentRect.width;
      boxHeight = entry.contentRect.height;
      update();
    }
  });
  function clearLayer() {
    current = -1;
    visible = undefined;
    root.hidden = true;
    root.replaceChildren();
    if (ink) { ink = undefined; onInk(); }
  }
  function destroy() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    signal.removeEventListener('abort', destroy);
    observer.disconnect();
    clock.destroy();
    clearLayer();
    root.remove();
  }
  function failed() {
    if (closed) return;
    destroy();
    onError();
  }
  function update() {
    if (closed) return;
    try {
      const picture = video ? { time: video.currentTime, width: video.videoWidth, height: video.videoHeight } : frame();
      const extent = boxHeight * (container.hasAttribute('data-subtitle-band') ? 0.75 : 1);
      const scale = picture.width && picture.height ? Math.min(boxWidth / picture.width, extent / picture.height) : 0;
      if (held || video?.seeking || !scale || !Number.isFinite(picture.time)) { if (current >= 0) clearLayer(); return; }
      const time = picture.time * 1000 - delayMs;
      const frameData = samples?.current(time);
      const doc = fixed ?? frameData?.doc;
      const origin = frameData?.origin ?? 0;
      const localTime = time - origin;
      const index = doc ? documentCueAt(doc.times, localTime) : -1;
      if (index < 0 || !doc) { if (current >= 0) clearLayer(); return; }
      const width = picture.width * scale, height = picture.height * scale;
      const resized = width !== previousWidth || height !== previousHeight;
      if (index !== current || resized || visible !== doc) {
        root.style.width = width + 'px';
        root.style.height = height + 'px';
        previousWidth = width;
        previousHeight = height;
        root.hidden = false;
        root.replaceChildren();
        doc.render(index, root, width, height, !resized && visible === doc && current >= 0 && current + 1 === index, picture);
        current = index;
        visible = doc;
        remeasure = true;
      }
      if (doc.animate?.(localTime)) remeasure = true;
      if (!remeasure) return;
      const mask = measure(root, masks, sami ? 8 : 1);
      remeasure = false;
      const started = Math.max(doc.times[index]! + origin, frameData?.start ?? -Infinity) + delayMs;
      ink = mask.rects.length ? { ...mask, cueId: frameData?.id ?? index + 1, started } : undefined;
      onInk(ink);
    } catch { failed(); }
  }
  function tick() {
    update();
    if (!closed) clock.request(tick);
  }
  function measured() { remeasure = true; update(); }
  const listen = { signal: lifetime.signal };
  root.addEventListener('load', measured, { ...listen, capture: true });
  root.addEventListener('error', failed, { ...listen, capture: true });
  root.addEventListener('transitionend', measured, listen);
  root.ownerDocument.fonts.addEventListener('loadingdone', measured, listen);
  for (const name of ['loadeddata', 'seeked', 'seeking', 'pause', 'resize']) video?.addEventListener(name, update, listen);
  signal.addEventListener('abort', destroy, { once: true });
  root.hidden = true;
  container.append(root);
  observer.observe(container);
  tick();
  return {
    destroy,
    delay(milliseconds: number) { delayMs = milliseconds; remeasure = true; update(); },
    hold(active: boolean) { held = active; if (!held) samples?.resume(); update(); },
  };
}
