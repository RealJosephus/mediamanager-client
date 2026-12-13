import { visibleHeight } from './window-appearance';

/** Place a fixed panel in the visible part of its viewport, including after panning or opening a keyboard. */
export function anchorPanel(panel: HTMLElement, trigger: HTMLElement, options: {
  above?: boolean; boundary?: HTMLElement; width: number; height?: number; align?: 'start' | 'end';
}) {
  function place() {
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
    const edges = options.boundary?.getBoundingClientRect();
    const left = Math.max(x, edges?.left ?? x) + 8;
    const right = Math.min(x + (viewport?.width ?? innerWidth), edges?.right ?? Infinity) - 8;
    const top = Math.max(y, edges?.top ?? y) + 8;
    const bottom = Math.min(y + visibleHeight(window), edges?.bottom ?? Infinity) - 8;
    const box = trigger.getBoundingClientRect(), above = box.top - 8 - top, below = bottom - box.bottom - 8;
    const preferAbove = options.above ?? false;
    const upwards = preferAbove ? above >= 100 || above >= below : below < 100 && above > below;
    const available = Math.max(0, Math.min(bottom - top, upwards ? above : below));
    panel.style.width = Math.max(0, Math.min(options.width, right - left)) + 'px';
    panel.style.maxHeight = Math.min(options.height ?? Infinity, available) + 'px';
    const fromRight = (options.align === 'end') !== (getComputedStyle(trigger).direction === 'rtl');
    const align = options.align ? fromRight ? box.right - panel.offsetWidth : box.left : (box.left + box.right - panel.offsetWidth) / 2;
    panel.style.left = Math.max(left, Math.min(right - panel.offsetWidth, align)) + 'px';
    panel.style.top = Math.max(top, Math.min(bottom - panel.offsetHeight, upwards ? box.top - 8 - panel.offsetHeight : box.bottom + 8)) + 'px';
    panel.dataset.side = upwards ? 'above' : 'below';
  }
  const observer = new ResizeObserver(place);
  observer.observe(panel);
  observer.observe(trigger);
  if (options.boundary) observer.observe(options.boundary);
  const scroll = (event: Event) => { if (!(event.target instanceof Node && panel.contains(event.target))) place(); };
  window.addEventListener('scroll', scroll, true);
  window.addEventListener('resize', place);
  window.addEventListener('host-insets-changed', place);
  window.visualViewport?.addEventListener('resize', place);
  window.visualViewport?.addEventListener('scroll', place);
  place();
  return () => {
    observer.disconnect();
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
