import { dialogHeight, visibleHeight } from './window-appearance';

/** Scroll just this list, even during a scaled popover transition. */
export function centerScrollItem(list: HTMLElement, item: Element) {
  const view = list.getBoundingClientRect(), row = item.getBoundingClientRect();
  if (!view.height || !row.height || list.scrollHeight <= list.clientHeight) return;
  const scale = view.height / list.offsetHeight;
  list.scrollTop += (row.top - view.top + row.height / 2) / scale - list.clientTop - list.clientHeight / 2;
}

/** Recenter on entry and layout changes, leaving normal scrolling and arrows alone. */
export function centerOnResize(pane: HTMLElement, current: () => Element | null) {
  let width = 0, height = 0;
  function center() {
    if (width === pane.clientWidth && height === pane.clientHeight) return;
    width = pane.clientWidth; height = pane.clientHeight;
    const row = current();
    if (row) centerScrollItem(pane, row);
  }
  center();
  return observePanelSize(center, pane);
}

export function observeScrollEdges(list: HTMLElement, focusable = false) {
  const edges = () => {
    if (focusable) list.tabIndex = list.scrollHeight > list.clientHeight + 1 ? 0 : -1;
    list.toggleAttribute('data-above', list.scrollTop > 1);
    list.toggleAttribute('data-below', list.scrollHeight - list.clientHeight - list.scrollTop > 1);
  };
  const observer = new ResizeObserver(edges);
  observer.observe(list);
  for (const group of list.children) observer.observe(group);
  list.addEventListener('scroll', edges, { passive: true });
  edges();
  return () => {
    observer.disconnect();
    list.removeEventListener('scroll', edges);
  };
}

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

/** A shortcut can move between bars or collapse into settings while its panel is open. */
export function playerPanelButton(stage: HTMLElement, group?: string) {
  const shortcut = group && stage.querySelector<HTMLElement>('[data-panel="' + group + '"]');
  return shortcut && shortcut.getClientRects().length ? shortcut : stage.querySelector<HTMLElement>('[data-panel=settings]');
}

/** Place a fixed panel in the visible part of its viewport, including after panning or opening a keyboard. */
export function anchorPanel(panel: HTMLElement, trigger: HTMLElement, options: {
  player?: HTMLElement; width: number; height?: number; align?: 'start' | 'end';
  point?: { x: number; y: number };
}) {
  const stage = options.player;
  const controls = stage?.querySelector<HTMLElement>('.controls');
  const nested = trigger.closest<HTMLElement>('.player-drawer');
  // The list, season picker and details share one frame, even while data is loading.
  const episodes = panel.dataset.menu === 'episodes';
  const drawer = !episodes && panel.hasAttribute('data-player-drawer');
  function place() {
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
    // A sub-menu replaces its parent in the same position.
    const menu = nested?.dataset.menu ?? panel.dataset.menu;
    const target = stage && (menu || !trigger.getClientRects().length) ? playerPanelButton(stage, menu) ?? trigger : trigger;
    const bounds = stage?.getBoundingClientRect();
    const viewportBottom = y + (drawer ? dialogHeight(panel) : visibleHeight(window));
    // In a portrait sheet the top strip owns its menus. Keep their origin at the
    // pressed button even if the list needs to extend past the inline picture.
    const portrait = window.matchMedia('(orientation: portrait)').matches;
    const inlineStrip = bounds && stage?.matches('.stage:not([data-immersive])') && target.closest('.player-strip') && portrait;
    const belowBoundary = !inlineStrip && bounds && bounds.top >= y && viewportBottom - bounds.bottom >= 240 && bounds.height < 250;
    const edges = !inlineStrip && bounds && (belowBoundary || bounds.height >= 250) ? bounds : undefined;
    const bar = controls?.getBoundingClientRect();
    const margin = stage ? 14 : 8;
    const left = Math.max(x + margin, (bounds?.left ?? x) + margin, bar?.left ?? x);
    const right = Math.min(x + (viewport?.width ?? innerWidth) - margin, (bounds?.right ?? Infinity) - margin, bar?.right ?? Infinity);
    const header = stage?.querySelector('.player-strip')?.getBoundingClientRect();
    const keepBars = edges && !belowBoundary && edges.height >= 300;
    const top = Math.max(y, belowBoundary ? bounds.bottom : keepBars && header ? header.bottom : edges?.top ?? y) + 8;
    const aboveBar = keepBars && bar && !target.closest('.controls');
    const compactBottom = Math.min(viewportBottom, belowBoundary ? Infinity : aboveBar ? bar.top : edges?.bottom ?? Infinity) - 8;
    // In portrait, expanding a drawer may borrow the transport row. Its bottom edge already excludes the safe area.
    const expandedBottom = drawer && portrait && aboveBar ? Math.min(viewportBottom, bar.bottom) - 8 : compactBottom;
    const expanded = drawer && portrait && panel.dataset.expanded === 'true';
    const bottom = expanded ? expandedBottom : compactBottom;
    const rtl = getComputedStyle(target).direction === 'rtl';
    let width = Math.max(0, Math.min(options.width, right - left));
    if (options.point) {
      panel.style.width = width + 'px';
      panel.style.maxHeight = Math.max(0, Math.min(options.height ?? Infinity, bottom - top)) + 'px';
      const { x, y } = options.point, height = panel.offsetHeight;
      const flip = rtl ? x - 4 - width >= left : x + 4 + width > right;
      const upwards = y + 4 + height > bottom && y - top > bottom - y;
      panel.style.left = Math.max(left, Math.min(right - width, flip ? x - 4 - width : x + 4)) + 'px';
      panel.style.top = Math.max(top, Math.min(bottom - height, upwards ? y - 4 - height : y + 4)) + 'px';
      panel.dataset.side = upwards ? 'above' : 'below';
      return;
    }
    const box = target.getBoundingClientRect(), above = box.top - 8 - top, below = bottom - box.bottom - 8;
    const preferAbove = stage && target.closest('.controls');
    const needed = stage ? 100 : Math.min(options.height ?? Infinity, panel.scrollHeight);
    const upwards = !belowBoundary && (preferAbove ? above >= 100 || above >= below : below < needed && above > below);
    const room = (edge: number) => Math.max(0, Math.min(edge - top, upwards ? above : edge - box.bottom - 8));
    const compact = Math.min(options.height ?? Infinity, room(compactBottom));
    const available = room(expandedBottom);
    let height = expanded ? available : compact;
    const fromRight = (options.align === 'end') !== rtl;
    let centeredTop: number | undefined;
    // In landscape a keyboard can leave less than a row under the trigger.
    // Borrow the controls' space for the title, field and its feedback.
    const short = drawer && height < 156 && panel.hasAttribute('data-short');
    const shortTop = `max(${y + 4}px, env(safe-area-inset-top, 0px), var(--host-top, 0px))`;
    if (drawer) panel.toggleAttribute('data-over-bars', short);
    if (episodes) {
      const start = belowBoundary || inlineStrip ? top : Math.max(y, header?.top ?? edges?.top ?? y) + 10;
      const end = belowBoundary || inlineStrip ? bottom : Math.min(viewportBottom, edges?.bottom ?? Infinity, bar?.bottom ?? Infinity) - 10;
      const shortSide = Math.min(bounds?.width ?? innerWidth, edges && !belowBoundary ? edges.height : visibleHeight(window));
      // Use the short edge so rotation keeps the same proportions and type scale.
      const baseWidth = 362, baseHeight = 384;
      const preferred = Math.max(.7, Math.min(1, shortSide * .7 / baseWidth));
      const fitBars = available >= baseHeight * .7 ? available / baseHeight : Infinity;
      const scale = Math.max(0, Math.min(preferred, fitBars, (right - left) / baseWidth, (end - start) / baseHeight));
      width = baseWidth * scale;
      height = baseHeight * scale;
      panel.style.setProperty('--episode-scale', String(scale));
      panel.style.height = height + 'px';
      if (height > available + .5) centeredTop = (start + end - height) / 2;
      panel.toggleAttribute('data-over-bars', centeredTop !== undefined);
    }
    panel.style.width = width + 'px';
    const endInset = viewportBottom < innerHeight ? '4px' : 'max(4px, var(--safe-bottom, 0px))';
    panel.style.maxHeight = short ? `max(0px, ${viewportBottom}px - ${endInset} - ${shortTop})` : height + 'px';
    const panelWidth = panel.offsetWidth;
    const align = options.align
      ? (fromRight
        ? (box.right - panelWidth < left && box.left + panelWidth <= right ? box.left : box.right - panelWidth)
        : (box.left + panelWidth > right && box.right - panelWidth >= left ? box.right - panelWidth : box.left))
      : (box.left + box.right - panelWidth) / 2;
    const anchoredLeft = Math.max(left, Math.min(right - panelWidth, align));
    panel.style.left = (centeredTop === undefined && !short ? anchoredLeft : rtl ? left : right - width) + 'px';
    panel.style.top = short ? shortTop
      : (centeredTop ?? Math.max(top, Math.min(bottom - panel.offsetHeight, upwards ? box.top - 8 - panel.offsetHeight : box.bottom + 8))) + 'px';
    panel.dataset.side = upwards ? 'above' : 'below';
    panel.toggleAttribute('data-inline-strip', !!inlineStrip);
    if (drawer) {
      const content = panel.querySelector<HTMLElement>(':scope > [data-group]:not([hidden])');
      const natural = panel.offsetHeight + (content ? content.scrollHeight - content.clientHeight : 0);
      panel.toggleAttribute('data-resizable', portrait && Math.min(natural, available) > compact + 1);
      panel.toggleAttribute('data-over-controls', expanded && !!aboveBar && panel.getBoundingClientRect().bottom > compactBottom + 1);
    }
  }
  const release = observePanelSize(place, panel, trigger, stage, controls);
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
    if (episodes) {
      panel.style.removeProperty('height');
      panel.style.removeProperty('--episode-scale');
    }
    panel.removeAttribute('data-over-bars');
    if (drawer) panel.removeAttribute('data-short');
    panel.style.removeProperty('max-height');
    panel.style.removeProperty('left');
    panel.style.removeProperty('top');
    delete panel.dataset.side;
    panel.removeAttribute('data-inline-strip');
    panel.removeAttribute('data-resizable');
    panel.removeAttribute('data-over-controls');
  };
}
