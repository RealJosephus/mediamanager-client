import type { BrowserMaskSource, MaskRect } from './video-mask-plan';
import { hasMediaKeys } from './video-shader-target';

export function relativeRect(element: Element, overlay: HTMLElement): MaskRect {
  const source = element.getBoundingClientRect(), target = overlay.getBoundingClientRect();
  return [source.left - target.left, source.top - target.top, source.width, source.height];
}

type FrameElement = HTMLVideoElement | HTMLCanvasElement;

export function browserMaskSource(element: FrameElement | HTMLDivElement | null, lifetime: AbortSignal): BrowserMaskSource | undefined {
  if (!element || lifetime.aborted || typeof createImageBitmap !== 'function') return;
  // The decoder can replace its canvas on a renderer change. Never sample sibling subtitle/OSD layers.
  const read = () => element instanceof HTMLDivElement ? element.querySelector<FrameElement>('video,canvas') : element;
  const initial = read();
  if (initial instanceof HTMLVideoElement && hasMediaKeys(initial)) return;
  return {
    lifetime,
    async sample(width, height) {
      lifetime.throwIfAborted();
      const surface = read();
      if (!surface?.isConnected) return null;
      if (surface instanceof HTMLVideoElement) {
        if (hasMediaKeys(surface)) throw new Error('Protected video');
        if (surface.seeking || surface.readyState < 2) return null;
      }
      return createImageBitmap(surface, { resizeWidth: width, resizeHeight: height, resizeQuality: 'low' });
    },
    rect(overlay) {
      const surface = read();
      if (!surface?.isConnected) return null;
      const [x, y, width, height] = relativeRect(surface, overlay);
      if (!width || !height) return null;
      const fit = getComputedStyle(surface).objectFit;
      if (fit !== 'contain' && fit !== 'cover') return [x, y, width, height];
      const w = surface instanceof HTMLVideoElement ? surface.videoWidth : surface.width;
      const h = surface instanceof HTMLVideoElement ? surface.videoHeight : surface.height;
      if (!w || !h) return null;
      const ratio = (fit === 'cover' ? Math.max : Math.min)(width / w, height / h);
      return [x + (width - w * ratio) / 2, y + (height - h * ratio) / 2, w * ratio, h * ratio];
    },
    onSeek(reset, signal) {
      let cancelFrame: (() => void) | undefined;
      function invalidate(event: Event) {
        cancelFrame?.();
        cancelFrame = undefined;
        reset();
        const video = event.target;
        if (event.type !== 'seeking' || !(video instanceof HTMLVideoElement) || !video.requestVideoFrameCallback) return;
        // A paused seek can change the media clock before the compositor replaces its bitmap.
        // Invalidate that sample when the new frame actually reaches the display.
        const id = video.requestVideoFrameCallback(() => {
          cancelFrame = undefined;
          if (!signal.aborted && video === read()) reset();
        });
        cancelFrame = () => video.cancelVideoFrameCallback(id);
      }
      signal.addEventListener('abort', () => cancelFrame?.(), { once: true });
      for (const event of ['seeking', 'emptied', 'resize']) element.addEventListener(event, invalidate, { signal, capture: true });
      element.addEventListener('seeked', reset, { signal, capture: true });
      if (element instanceof HTMLDivElement) {
        let surface = read();
        const observer = new MutationObserver(() => {
          const next = read();
          if (next !== surface) { surface = next; reset(); }
        });
        observer.observe(element, { childList: true, subtree: true });
        signal.addEventListener('abort', () => observer.disconnect(), { once: true });
      }
    },
  };
}
