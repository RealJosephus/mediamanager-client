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

const screens = new WeakMap<Window, ReturnType<typeof observeScreen>>();

function observeScreen(owner: Window) {
  const viewers = new Set<() => void>();
  let query: MediaQueryList | undefined;
  let density = 0;
  function check() {
    const ratio = owner.devicePixelRatio || 1;
    if (density === ratio) return;
    density = ratio;
    query?.removeEventListener('change', check);
    query = owner.matchMedia('(resolution: ' + ratio + 'dppx)');
    query.addEventListener('change', check);
    for (const listener of viewers) listener();
  }
  check();
  owner.addEventListener('resize', check);
  owner.document.addEventListener('visibilitychange', check);
  // Some display overrides update devicePixelRatio without dispatching
  // either event. Share a single idle check across all paused layers.
  const timer = owner.setInterval(check, 1000);
  return { viewers, close() {
    owner.clearInterval(timer);
    query?.removeEventListener('change', check);
    owner.removeEventListener('resize', check);
    owner.document.removeEventListener('visibilitychange', check);
    screens.delete(owner);
  } };
}

/** A monitor switch need not change any CSS dimensions or present a new
 * video frame. Subscribe to the window actually showing this surface. */
export function watchSubtitleDensity(element: HTMLElement, changed: () => void) {
  const surface = element.closest('.surface') ?? element;
  let density = element.ownerDocument.defaultView?.devicePixelRatio || 1;
  let screen: ReturnType<typeof observeScreen> | undefined;
  function update() {
    const ratio = element.ownerDocument.defaultView?.devicePixelRatio || 1;
    if (density === ratio) return;
    density = ratio;
    changed();
  }
  function detach() {
    if (!screen) return;
    screen.viewers.delete(update);
    if (!screen.viewers.size) screen.close();
    screen = undefined;
  }
  function attach() {
    detach();
    const owner = element.ownerDocument.defaultView;
    if (!owner) return;
    screen = screens.get(owner) ?? observeScreen(owner);
    screens.set(owner, screen);
    screen.viewers.add(update);
    update();
  }
  attach();
  surface.addEventListener('subtitle-window-changed', attach);
  return () => {
    surface.removeEventListener('subtitle-window-changed', attach);
    detach();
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
