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
const colors = {
  canvas: '#0A0A0A', video: '#000000', photo: '#000000', light: '#FFFFFF', dark: '#0A0A0A',
  sepia: '#ECE8DF', administration: '#F5F5F7',
} as const;
type Surface = keyof typeof colors;
type PresentationOptions = { edgeLocked?: boolean; orientation?: 'portrait' | 'landscape' };
type Appearance = { surface: Surface; hidden: boolean } & PresentationOptions;
type WindowState = PresentationOptions & { enabled: boolean; light: boolean; hidden: boolean; rtl: boolean };
const surfaces = new Set<Appearance>();
let schedule: (() => void) | undefined;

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
    if (meta && meta.content !== colors[surface]) meta.content = colors[surface];
    if (!apply) return;
    const light = surface === 'light' || surface === 'sepia' || surface === 'administration';
    const state: WindowState = { enabled: !composing && !!backStack.top, light, hidden, rtl: root.dir === 'rtl' };
    if (orientation && hidden) state.orientation = orientation;
    if (edgeLocked) state.edgeLocked = true;
    const key = JSON.stringify(state);
    if (key === sent) return;
    sent = key;
    pending = pending.then(async () => {
      if (!alive || key !== sent) return;
      try { await apply(state); }
      catch { if (key === sent) sent = ''; }
    });
  }
  const enqueue = () => { if (!scheduled) { scheduled = true; queueMicrotask(sync); } };
  const start = () => { composing = true; enqueue(); };
  const end = () => { composing = false; enqueue(); };
  const resume = () => { if (!document.hidden) { refreshInsets(); sent = ''; end(); } };
  const direction = new MutationObserver(enqueue);
  direction.observe(root, { attributes: true, attributeFilter: ['dir'] });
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
