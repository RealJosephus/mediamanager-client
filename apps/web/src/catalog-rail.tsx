import { useMessages } from '@mediamanager/i18n/react';
import { Children, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { SourceCardShape } from '@mediamanager/plugin-sdk';
import { Icon } from './icon';

/** Touch scrolls natively. A mouse press remains a normal card click until it travels 6px. */
export function bindRailDrag(track: HTMLElement, vertical = false) {
  const offset = vertical ? 'scrollTop' : 'scrollLeft';
  const coordinate = vertical ? 'clientY' : 'clientX';
  let press: { id: number; start: number; offset: number; dragging: boolean } | undefined;
  let samples: { point: number; time: number }[] = [];
  let animation = 0, suppress = false;
  function stop() { cancelAnimationFrame(animation); }
  function down(event: PointerEvent) {
    stop();
    suppress = false;
    if (event.button || !event.isPrimary || event.pointerType === 'touch') return;
    if (vertical ? track.clientHeight >= track.scrollHeight : track.clientWidth >= track.scrollWidth) return;
    press = { id: event.pointerId, start: event[coordinate], offset: track[offset], dragging: false };
    samples = [{ point: event[coordinate], time: event.timeStamp }];
  }
  function move(event: PointerEvent) {
    if (!press || event.pointerId !== press.id) return;
    const distance = event[coordinate] - press.start;
    if (!press.dragging) {
      if (Math.abs(distance) < 6) return;
      press.dragging = true;
      track.setPointerCapture(press.id);
      track.dataset.dragging = 'true';
    }
    event.preventDefault();
    track[offset] = press.offset - distance;
    samples = samples.filter(sample => event.timeStamp - sample.time <= 100);
    samples.push({ point: event[coordinate], time: event.timeStamp });
  }
  function finish(event: PointerEvent) {
    if (!press || press.id !== event.pointerId) return;
    const { dragging, id } = press;
    press = undefined;
    if (!dragging) return;
    delete track.dataset.dragging;
    if (track.hasPointerCapture(id)) track.releasePointerCapture(id);
    const first = samples.find(sample => event.timeStamp - sample.time <= 100);
    suppress = event.type === 'pointerup';
    if (!suppress || !first || document.documentElement.hasAttribute('data-reduced-motion')) return;
    let velocity = (first.point - event[coordinate]) / Math.max(1, event.timeStamp - first.time);
    let previous = performance.now(), position = track[offset];
    function coast(now: number) {
      const elapsed = Math.min(48, now - previous), decay = Math.exp(-elapsed / 325);
      previous = now;
      position += velocity * 325 * (1 - decay);
      velocity *= decay;
      track[offset] = position;
      if (Math.abs(position - track[offset]) < 1 && Math.abs(velocity) > .014) animation = requestAnimationFrame(coast);
    }
    if (Math.abs(velocity) > .08) animation = requestAnimationFrame(coast);
  }
  function click(event: MouseEvent) {
    if (suppress && event.detail) { event.preventDefault(); event.stopImmediatePropagation(); }
    suppress = false;
  }
  const preventDrag = (event: Event) => event.preventDefault();
  track.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  track.addEventListener('lostpointercapture', finish);
  track.addEventListener('click', click, true);
  track.addEventListener('dragstart', preventDrag);
  track.addEventListener('wheel', stop, { passive: true });
  return { stop, release() {
    stop();
    track.removeEventListener('pointerdown', down);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    track.removeEventListener('lostpointercapture', finish);
    track.removeEventListener('click', click, true);
    track.removeEventListener('dragstart', preventDrag);
    track.removeEventListener('wheel', stop);
  } };
}

function feather(element: HTMLElement) {
  const offset = Math.abs(element.scrollLeft);
  const hasPrev = offset >= 1, hasNext = element.scrollWidth - element.clientWidth - offset >= 1;
  element.dataset.feather = hasPrev && hasNext ? 'both' : hasPrev ? 'start' : hasNext ? 'end' : 'none';
  return { hasPrev, hasNext };
}

export function moveAlongRow(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const row = event.currentTarget;
  const buttons = [...row.querySelectorAll<HTMLButtonElement>(':scope > button:enabled, :scope > .media-card > button.card-link:enabled')];
  const index = buttons.findIndex(button => button === event.target);
  if (index < 0) return;
  event.preventDefault();
  const step = (event.key === 'ArrowLeft') !== (getComputedStyle(row).direction === 'rtl') ? -1 : 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    (index + step + buttons.length) % buttons.length;
  buttons[next]?.focus({ preventScroll: true });
  buttons[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function revealTab(element: HTMLElement, keepFocus = false) {
  if (element.scrollWidth <= element.clientWidth) return;
  const tab = (keepFocus && element.querySelector(':scope > button:focus-visible')) ||
    element.querySelector('[aria-pressed=true], [aria-current=page]');
  if (tab) revealRailItem(element, tab);
}

export function revealRailItem(element: HTMLElement, tab: Element) {
  // Only pan the rail. A resize or a changing queue count must not scroll the page.
  const bounds = element.getBoundingClientRect(), item = tab.getBoundingClientRect();
  // Match keyboard navigation's scroll padding so the selected tab clears the edge fades.
  const inset = Math.min(parseFloat(getComputedStyle(element).scrollPaddingInlineStart) || 0,
    Math.max(0, (bounds.width - item.width) / 2));
  if (item.left < bounds.left + inset) element.scrollLeft += item.left - bounds.left - inset;
  else if (item.right > bounds.right - inset) element.scrollLeft += item.right - bounds.right + inset;
}

export function useButtonRail<T extends HTMLElement>(count: number) {
  const nav = useRef<T>(null);
  useLayoutEffect(() => {
    const element = nav.current;
    if (!element) return;
    const update = () => feather(element);
    const observer = new ResizeObserver(() => {
      if (element.classList.contains('catalog-tabs')) revealTab(element, true);
      update();
    });
    observer.observe(element);
    for (const tab of element.children) observer.observe(tab);
    const drag = bindRailDrag(element);
    const reveal = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches(':focus-visible, [data-gamepad] :focus')) {
        drag.stop();
        event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    };
    element.addEventListener('focusin', reveal);
    element.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      element.removeEventListener('focusin', reveal);
      element.removeEventListener('scroll', update);
      drag.release();
    };
  }, [count]);
  return nav;
}

export function CatalogTabs({ children, selected, label, className }: { children: ReactNode; selected?: string; label?: string; className?: string }) {
  const count = Children.count(children);
  const nav = useButtonRail<HTMLElement>(count);
  useLayoutEffect(() => {
    revealTab(nav.current!);
  }, [selected, count]);
  return <nav ref={nav} aria-label={label} className={['catalog-tabs rail-track', className].filter(Boolean).join(' ')} onKeyDown={moveAlongRow}>{children}</nav>;
}

export function CatalogRail({ shape, children, count }: { shape?: SourceCardShape; children: ReactNode; count: number }) {
  const t = useMessages(), track = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement>(null), next = useRef<HTMLButtonElement>(null);
  const drag = useRef<ReturnType<typeof bindRailDrag>>(undefined);
  useLayoutEffect(() => {
    const element = track.current!;
    function updateEdges() {
      const { hasPrev, hasNext } = feather(element);
      previous.current!.hidden = !hasPrev;
      next.current!.hidden = !hasNext;
    }
    function measure() {
      updateEdges();
      const first = element.firstElementChild?.querySelector('.card-art, .cast-avatar, .extra-thumb, img, .icon') ?? element.firstElementChild;
      if (first) {
        const box = first.getBoundingClientRect();
        element.parentElement!.style.setProperty('--art-center', (box.top + box.height / 2 - element.parentElement!.getBoundingClientRect().top) + 'px');
      }
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    element.addEventListener('scroll', updateEdges, { passive: true });
    drag.current = bindRailDrag(element);
    return () => { observer.disconnect(); element.removeEventListener('scroll', updateEdges); drag.current?.release(); };
  }, [shape, count]);
  function page(direction: number) {
    const element = track.current!, width = element.firstElementChild?.getBoundingClientRect().width ?? 0;
    if (!width) return;
    drag.current?.stop();
    const style = getComputedStyle(element), gap = parseFloat(style.columnGap), stride = width + gap;
    const usable = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const perPage = Math.max(1, Math.floor((usable + gap + 1) / stride));
    // A drag can leave a partial card at either end. Keep the next unread card in view.
    const offset = Math.abs(element.scrollLeft);
    const start = direction > 0 ? Math.floor((offset + 1) / stride) : Math.ceil((offset - 1) / stride);
    element.scrollTo({ left: (start + direction * perPage) * stride * (style.direction === 'rtl' ? -1 : 1),
      behavior: document.documentElement.hasAttribute('data-reduced-motion') ? 'instant' : 'smooth' });
  }
  return <div className="catalog-rail">
    <button hidden ref={previous} className="rail-paddle" aria-label={t('home:previous')} onClick={() => page(-1)}><Icon name="chevron-left" /></button>
    <div ref={track} className={shape ? 'rail-track home-strip' : 'rail-track'} data-shape={shape} onKeyDown={moveAlongRow}>{children}</div>
    <button hidden ref={next} className="rail-paddle" aria-label={t('home:next')} onClick={() => page(1)}><Icon name="chevron-right" /></button>
  </div>;
}
