import { backStack, useForeground } from '@mediamanager/app-state/back-stack';
import { useLayoutEffect, type CSSProperties } from 'react';

const edges = ['top', 'right', 'bottom', 'left'] as const;
type Insets = Record<typeof edges[number], number> & { keyboard?: number };

export function visibleHeight(win: Window) {
  const viewport = win.visualViewport;
  const keyboard = parseFloat(win.document.documentElement.style.getPropertyValue('--host-keyboard')) || 0;
  // Some engines shrink the visual viewport and report the same inset separately.
  return Math.max(0, Math.min(viewport?.height ?? win.innerHeight, win.innerHeight - (viewport?.offsetTop ?? 0) - keyboard));
}

/** A narrow phone turned sideways also needs the compact catalog and centered menus. */
export const compactHeight = 480;

// The software keyboard can shrink the visual viewport without changing media queries.
export function dialogHeight(dialog: HTMLElement) {
  const height = visibleHeight(dialog.ownerDocument.defaultView!);
  dialog.toggleAttribute('data-short', height < 300);
  return height;
}

/** A fast scroll can deliver both the old and new visibility of one element together. */
export function observeIntersection(target: Element, update: (entry: IntersectionObserverEntry) => void, options?: IntersectionObserverInit) {
  const observer = new IntersectionObserver(records => {
    const latest = records.at(-1);
    if (latest) update(latest);
  }, options);
  observer.observe(target);
  return () => { observer.disconnect(); observer.takeRecords(); };
}

export function observeViewport(win: Window, resize: () => void) {
  const viewport = win.visualViewport;
  resize();
  win.addEventListener('resize', resize);
  win.addEventListener('host-insets-changed', resize);
  viewport?.addEventListener('resize', resize);
  viewport?.addEventListener('scroll', resize);
  return () => {
    win.removeEventListener('resize', resize);
    win.removeEventListener('host-insets-changed', resize);
    viewport?.removeEventListener('resize', resize);
    viewport?.removeEventListener('scroll', resize);
  };
}

export function fitViewport(view: HTMLElement, sheetBelow?: number) {
  const win = view.ownerDocument.defaultView!, viewport = win.visualViewport;
  return observeViewport(win, () => {
    const height = dialogHeight(view);
    view.toggleAttribute('data-obscured', height < win.innerHeight);
    if (sheetBelow) view.dataset.sheet = String(win.innerWidth < sheetBelow);
    // The new viewport lays out before its resize callback. Keep unobstructed views
    // responsive on that first frame, and still respect a keyboard or zoomed viewport.
    const full = height === win.innerHeight && CSS.supports('height', '100dvh');
    view.style.setProperty('--visible-height', full ? '100dvh' : height + 'px');
    view.style.top = (viewport?.offsetTop ?? 0) + 'px';
    view.style.bottom = Math.max(0, win.innerHeight - (viewport?.offsetTop ?? 0) - height) + 'px';
  });
}

const colors = {
  canvas: '#0A0A0A', video: '#000000', photo: '#000000', light: '#FFFFFF', dark: '#0A0A0A',
  sepia: '#ECE8DF', administration: '#F5F5F7',
} as const;
type Surface = keyof typeof colors;
type PresentationOptions = { edgeLocked?: boolean; orientation?: 'portrait' | 'landscape' };
type Appearance = { surface: Surface; hidden: boolean } & PresentationOptions;
type WindowState = PresentationOptions & { brightness?: number; enabled: boolean; light: boolean; hidden: boolean; rtl: boolean; locale: string };
const surfaces = new Set<Appearance>();
let schedule: (() => void) | undefined;

let windowBrightness: number | undefined;
let override: { owner: symbol; percent: number } | undefined;

/** A host that exposes independent window brightness returns its current value on appearance changes. */
export function brightnessControl() {
  const owner = Symbol();
  return {
    read: () => override?.percent ?? windowBrightness,
    write(percent: number) {
      if (windowBrightness === undefined || !Number.isFinite(percent)) return;
      override = { owner, percent: Math.min(100, Math.max(0, Math.round(percent))) };
      schedule?.();
    },
    release() {
      if (override?.owner !== owner) return;
      override = undefined;
      schedule?.();
    },
  };
}

export function videoOrientation(aspect?: number): PresentationOptions {
  return aspect && Number.isFinite(aspect) && aspect > 0 && aspect !== 1
    ? { orientation: aspect > 1 ? 'landscape' : 'portrait' } : {};
}

export function useWindowAppearance(surface?: Surface, hidden = false, options: PresentationOptions = {}) {
  const { orientation, edgeLocked } = options;
  const active = useForeground();
  useLayoutEffect(() => {
    if (!active || !surface) return;
    const appearance = { surface, hidden, orientation, edgeLocked };
    surfaces.add(appearance);
    schedule?.();
    return () => { surfaces.delete(appearance); schedule?.(); };
  }, [active, surface, hidden, orientation, edgeLocked]);
}

// A live inset always wins over a delayed playback sample, including when a bar goes away.
export function hostSafeArea(pixels?: Insets) {
  if (!pixels) return;
  const scale = window.devicePixelRatio || 1;
  return Object.fromEntries(edges.map(edge => ['--host-' + edge,
    'var(--live-inset-' + edge + ', ' + pixels[edge] / scale + 'px)'])) as CSSProperties;
}

export function connectWindowAppearance(apply?: (state: WindowState) => Promise<unknown>) {
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const previous = meta?.content;
  let alive = true, scheduled = false, composing = false, sent = '';
  let pending = Promise.resolve();
  let pixels: Insets | undefined;
  function refreshInsets() {
    if (!pixels) return;
    const scale = window.devicePixelRatio || 1;
    const keyboard = Number.isFinite(pixels.keyboard) ? Math.max(0, pixels.keyboard!) / scale : 0;
    root.style.setProperty('--host-keyboard', keyboard + 'px');
    for (const edge of edges) {
      root.style.setProperty('--live-inset-' + edge, pixels[edge] / scale + 'px');
      root.style.setProperty('--host-' + edge, 'var(--live-inset-' + edge + ')');
    }
  }
  function insetsChanged(event: Event) {
    const next = (event as CustomEvent<Insets>).detail;
    if (!next || !edges.every(edge => Number.isFinite(next[edge]) && next[edge] >= 0)) return;
    pixels = next;
    refreshInsets();
  }
  function sync() {
    scheduled = false;
    if (!alive) return;
    const { surface, hidden, orientation, edgeLocked }: Appearance =
      [...surfaces].at(-1) ?? { surface: 'canvas', hidden: false };
    const palette = surface === 'canvas' && root.dataset.theme === 'light' ? 'administration' : surface;
    if (meta && meta.content !== colors[palette]) meta.content = colors[palette];
    if (!apply) return;
    const light = palette === 'light' || palette === 'sepia' || palette === 'administration';
    const state: WindowState = { enabled: !composing && !!backStack.top, light, hidden, rtl: root.dir === 'rtl', locale: root.lang };
    if (surface === 'video' && override) state.brightness = override.percent;
    if (orientation && hidden) state.orientation = orientation;
    if (edgeLocked) state.edgeLocked = true;
    const key = JSON.stringify(state);
    if (key === sent) return;
    sent = key;
    pending = pending.then(async () => {
      if (!alive || key !== sent) return;
      try {
        const reply = await apply(state) as { brightness?: number } | undefined;
        if (alive && key === sent) {
          const value = reply?.brightness;
          windowBrightness = typeof value === 'number' && value >= 0 && value <= 100 ? value : undefined;
        }
      } catch {
        if (key === sent) { sent = ''; override = undefined; windowBrightness = undefined; }
      }
    });
  }
  const enqueue = () => { if (!scheduled) { scheduled = true; queueMicrotask(sync); } };
  const start = () => { composing = true; enqueue(); };
  const end = () => { composing = false; enqueue(); };
  const resume = () => { if (!document.hidden) { refreshInsets(); sent = ''; end(); } };
  const direction = new MutationObserver(enqueue);
  direction.observe(root, { attributes: true, attributeFilter: ['dir', 'lang', 'data-theme'] });
  const unsubscribe = backStack.subscribe(enqueue);
  window.addEventListener('host-insets-changed', insetsChanged);
  window.addEventListener('resize', refreshInsets);
  window.addEventListener('compositionstart', start);
  window.addEventListener('compositionend', end);
  document.addEventListener('visibilitychange', resume);
  schedule = enqueue;
  enqueue();
  return () => {
    alive = false;
    schedule = undefined;
    override = undefined;
    windowBrightness = undefined;
    direction.disconnect();
    unsubscribe();
    window.removeEventListener('host-insets-changed', insetsChanged);
    window.removeEventListener('resize', refreshInsets);
    window.removeEventListener('compositionstart', start);
    window.removeEventListener('compositionend', end);
    document.removeEventListener('visibilitychange', resume);
    if (meta && previous !== undefined) meta.content = previous;
    root.style.removeProperty('--host-keyboard');
    for (const edge of edges) {
      root.style.removeProperty('--live-inset-' + edge);
      root.style.removeProperty('--host-' + edge);
    }
  };
}
