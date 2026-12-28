/** Half-open pixel runs in the unshifted source element's coordinate space. */
export interface SubtitleInk {
  element: HTMLElement;
  width: number;
  height: number;
  rects: Int32Array;
  cueId: number;
  flags: number;
  reserveHeight?: number;
  started?: number;
  ended?: number;
}
export type PublishInk = (ink?: SubtitleInk) => void;

/** Stay exact for ordinary subtitles. A pathological checkerboard has millions
 * of runs. Coarsen only that case to per-row bounds without dropping pixels. */
export function bitmapInk(rgba: Uint8ClampedArray, width: number, height: number) {
  const runs: number[] = [];
  const last = new Int32Array(width);
  last.fill(-1);
  let coarse = false;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width;) {
      if (!rgba[4 * (row + x) + 3]) { x++; continue; }
      const left = x++;
      if (coarse) {
        x = width;
        while (!rgba[4 * (row + x - 1) + 3]) x--;
      } else {
        while (x < width && rgba[4 * (row + x) + 3]) x++;
      }
      const position = last[left]!;
      if (!coarse && position >= 0 && runs[position + 2] === x && runs[position + 3] === y) {
        runs[position + 3] = y + 1;
        continue;
      }
      last[left] = runs.length;
      runs.push(left, y, x, y + 1);
      if (coarse) break;
      if (runs.length >= 65536 * 4) {
        runs.length = 0;
        coarse = true;
        y = -1;
        break;
      }
    }
  }
  return Int32Array.from(runs);
}

/** A monitor switch need not change any CSS dimensions or present a new
 * video frame. Re-arm the query on the window that now owns the surface. */
export function watchSubtitleDensity(element: HTMLElement, changed: () => void) {
  const surface = element.closest('.surface') ?? element;
  let query: MediaQueryList | undefined;
  let density = element.ownerDocument.defaultView?.devicePixelRatio || 1;
  function subscribe() {
    query?.removeEventListener('change', subscribe);
    const owner = element.ownerDocument.defaultView;
    const next = owner?.devicePixelRatio || 1;
    query = owner?.matchMedia('(resolution: ' + next + 'dppx)');
    query?.addEventListener('change', subscribe);
    if (next === density) return;
    density = next;
    changed();
  }
  subscribe();
  surface.addEventListener('subtitle-window-changed', subscribe);
  return () => {
    query?.removeEventListener('change', subscribe);
    surface.removeEventListener('subtitle-window-changed', subscribe);
  };
}

/** Keep the pending callback on the window actually showing the surface.
 * The opener can stop receiving animation frames while minimized. */
export function subtitleFrameClock(element: HTMLElement) {
  const surface = element.closest('.surface') ?? element;
  let owner = element.ownerDocument.defaultView ?? window;
  let pending: (() => void) | undefined, id = 0;
  function paint() {
    id = 0;
    const run = pending;
    pending = undefined;
    run?.();
  }
  function cancel() {
    if (pending) owner.cancelAnimationFrame(id);
    pending = undefined;
  }
  function request(next: () => void) {
    cancel();
    owner = element.ownerDocument.defaultView ?? window;
    pending = next;
    id = owner.requestAnimationFrame(paint);
  }
  function moved() { if (pending) request(pending); }
  surface.addEventListener('subtitle-window-changed', moved);
  return { request, cancel, destroy() { cancel(); surface.removeEventListener('subtitle-window-changed', moved); } };
}
