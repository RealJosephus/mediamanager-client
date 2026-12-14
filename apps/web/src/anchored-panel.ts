import { visibleHeight } from './window-appearance';

// Changing a panel's width or max-height can also resize the observed element.
// Keep initial placement synchronous, then batch resize writes outside the observer delivery.
export function observePanelSize(update: () => void, ...elements: (HTMLElement | null | undefined)[]) {
  let frame: number | undefined;
  const observer = new ResizeObserver(() => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => { frame = undefined; update(); });
  });
  for (const element of elements) if (element) observer.observe(element);
  return () => {
    observer.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}

/** Place a fixed panel in the visible part of its viewport, including after panning or opening a keyboard. */
export function anchorPanel(panel: HTMLElement, trigger: HTMLElement, options: {
  above?: boolean; boundary?: HTMLElement; width: number | (() => number); height?: number | (() => number); align?: 'start' | 'end';
  fallback?: HTMLElement | null; minBoundaryHeight?: number; preferBelowBoundary?: boolean;
}) {
  function place() {
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
    const target = trigger.getClientRects().length ? trigger : options.fallback ?? trigger;
    const bounds = options.boundary?.getBoundingClientRect();
    const viewportBottom = y + visibleHeight(window);
    const belowBoundary = options.preferBelowBoundary && bounds && bounds.top >= y &&
      viewportBottom - bounds.bottom >= 256 && matchMedia('(orientation: portrait)').matches;
    const edges = bounds && (belowBoundary || bounds.height >= (options.minBoundaryHeight ?? 0)) ? bounds : undefined;
    const left = Math.max(x, edges?.left ?? x) + 8;
    const right = Math.min(x + (viewport?.width ?? innerWidth), edges?.right ?? Infinity) - 8;
    const top = Math.max(y, belowBoundary ? bounds.bottom : edges?.top ?? y) + 8;
    const bottom = Math.min(viewportBottom, belowBoundary ? Infinity : edges?.bottom ?? Infinity) - 8;
    const box = target.getBoundingClientRect(), above = box.top - 8 - top, below = bottom - box.bottom - 8;
    const preferAbove = target === trigger && options.above;
    const upwards = !belowBoundary && (preferAbove ? above >= 100 || above >= below : below < 100 && above > below);
    const available = Math.max(0, Math.min(bottom - top, upwards ? above : below));
    const width = typeof options.width === 'function' ? options.width() : options.width;
    panel.style.width = Math.max(0, Math.min(width, right - left)) + 'px';
    const height = typeof options.height === 'function' ? options.height() : options.height;
    panel.style.maxHeight = Math.min(height ?? Infinity, available) + 'px';
    const fromRight = (options.align === 'end') !== (getComputedStyle(target).direction === 'rtl');
    const align = options.align ? fromRight ? box.right - panel.offsetWidth : box.left : (box.left + box.right - panel.offsetWidth) / 2;
    panel.style.left = Math.max(left, Math.min(right - panel.offsetWidth, align)) + 'px';
    panel.style.top = Math.max(top, Math.min(bottom - panel.offsetHeight, upwards ? box.top - 8 - panel.offsetHeight : box.bottom + 8)) + 'px';
    panel.dataset.side = upwards ? 'above' : 'below';
  }
  const release = observePanelSize(place, panel, trigger, options.fallback, options.boundary);
  const scroll = (event: Event) => { if (!(event.target instanceof Node && panel.contains(event.target))) place(); };
  window.addEventListener('scroll', scroll, true);
  window.addEventListener('resize', place);
  window.addEventListener('host-insets-changed', place);
  window.visualViewport?.addEventListener('resize', place);
  window.visualViewport?.addEventListener('scroll', place);
  place();
  return () => {
    release();
    window.removeEventListener('scroll', scroll, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('host-insets-changed', place);
    window.visualViewport?.removeEventListener('resize', place);
    window.visualViewport?.removeEventListener('scroll', place);
    panel.style.removeProperty('width');
    panel.style.removeProperty('max-height');
    panel.style.removeProperty('left');
    panel.style.removeProperty('top');
    delete panel.dataset.side;
  };
}
