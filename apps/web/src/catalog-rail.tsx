import { useMessages } from '@mediamanager/i18n/react';
import { Children, useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { SourceCardShape } from '@mediamanager/plugin-sdk';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { MediaFileList } from './media-file-list';

export function HomeHeading({ title, edit, onOpen, children, busy }: { title: string; edit?: () => void; onOpen?: () => void; children?: ReactNode; busy?: boolean }) {
  const t = useMessages(), Heading = edit ? 'h1' : 'h2';
  const clickable = !!onOpen && !edit;
  return <header className={edit ? 'home-title' : clickable ? 'home-row-head' : undefined}>
    <Heading dir="auto" title={title}>
      {clickable ? <button type="button" role="link" className="home-row-title" disabled={busy} onClick={onOpen}>{title}</button> : title}
    </Heading>
    {edit ? <div className="home-title-actions">
      {children}
      <button type="button" className="home-customize" aria-haspopup="dialog"
        onClick={event => { event.currentTarget.focus({ preventScroll: true }); edit(); }}
        title={t('home:customize')} aria-label={t('home:customize')}>
        <Icon name="sliders" size={18} /><span>{t('home:customize')}</span>
      </button>
    </div> : children}
    {clickable && <button type="button" className="home-row-all" disabled={busy}
      aria-label={t('library:viewAllCredits') + ' · ' + title} onClick={onOpen}>
      <span>{t('library:viewAllCredits')}</span><Icon name="chevron-right" size={15} />
    </button>}
  </header>;
}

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

function feather(element: HTMLElement, vertical = false) {
  const offset = vertical ? element.scrollTop : Math.abs(element.scrollLeft);
  const overflow = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
  // Rounded client and scroll widths can differ by one pixel at the physical edge.
  const hasPrev = offset > 1, hasNext = overflow - offset > 1;
  element.dataset.feather = hasPrev && hasNext ? 'both' : hasPrev ? 'start' : hasNext ? 'end' : 'none';
  return { hasPrev, hasNext };
}

export function moveAlongRow(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = event.currentTarget;
  const vertical = row.classList.contains('catalog-tabs') && getComputedStyle(row).flexDirection === 'column';
  const previous = vertical ? 'ArrowUp' : 'ArrowLeft', forward = vertical ? 'ArrowDown' : 'ArrowRight';
  if (![previous, forward, 'Home', 'End'].includes(event.key)) return;
  const buttons = [...row.querySelectorAll<HTMLButtonElement>(':scope > button:enabled, :scope > .media-card > button.card-link:enabled')];
  const index = buttons.findIndex(button => button === event.target);
  if (index < 0) return;
  event.preventDefault();
  const reverse = !vertical && getComputedStyle(row).direction === 'rtl';
  const step = (event.key === previous) !== reverse ? -1 : 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    (index + step + buttons.length) % buttons.length;
  buttons[next]?.focus({ preventScroll: true });
  buttons[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function revealTab(element: HTMLElement, keepFocus = false) {
  if (element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight) return;
  const multi = element.classList.contains('scope-chips');
  const selected = element.querySelectorAll('[aria-pressed=true], [aria-pressed=mixed], [aria-current=page]');
  // Keep the sole active scope in view, but don't undo manual scrolling across multiple active groups.
  const tab = ((keepFocus || multi) && element.querySelector(':scope > button:is(:focus-visible, [data-gamepad] :focus)')) ||
    (!multi || selected.length === 1 ? selected[0] : undefined);
  if (tab) revealRailItem(element, tab);
}

export function revealRailItem(element: HTMLElement, tab: Element, center = false) {
  // Only pan the rail. A resize or a changing queue count must not scroll the page.
  const bounds = element.getBoundingClientRect(), item = tab.getBoundingClientRect();
  const style = getComputedStyle(element);
  // Match keyboard navigation's scroll padding so the selected tab clears the edge fades.
  const vertical = style.flexDirection === 'column';
  const start = vertical ? item.top - bounds.top : item.left - bounds.left;
  const end = vertical ? bounds.bottom - item.bottom : bounds.right - item.right;
  const padding = parseFloat(vertical ? style.scrollPaddingBlockStart : style.scrollPaddingInlineStart) || 0;
  const inset = Math.min(padding, Math.max(0, (start + end) / 2));
  const axis = vertical ? 'scrollTop' : 'scrollLeft';
  if (center) element[axis] += (start - end) / 2;
  else if (start < inset) element[axis] += start - inset;
  else if (end < inset) element[axis] += inset - end;
}

export function useButtonRail<T extends HTMLElement>(count: number, selected?: string) {
  const nav = useRef<T>(null);
  useLayoutEffect(() => {
    const element = nav.current;
    if (!element) return;
    const tabs = element.classList.contains('catalog-tabs');
    let vertical = tabs && getComputedStyle(element).flexDirection === 'column';
    let drag = bindRailDrag(element, vertical);
    const update = () => feather(element, vertical);
    const observer = new ResizeObserver(() => {
      if (tabs) {
        const column = getComputedStyle(element).flexDirection === 'column';
        if (column !== vertical) {
          drag.release();
          vertical = column;
          drag = bindRailDrag(element, vertical);
        }
      }
      revealTab(element, true);
      update();
    });
    observer.observe(element);
    for (const tab of element.children) observer.observe(tab);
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
  useLayoutEffect(() => {
    if (nav.current) revealTab(nav.current);
  }, [selected, count]);
  return nav;
}

export function CatalogTabs({ children, selected, label, className }: { children: ReactNode; selected?: string; label?: string; className?: string }) {
  const count = Children.count(children);
  const nav = useButtonRail<HTMLElement>(count, selected);
  useLayoutEffect(() => {
    // Back can change pages while focus is still on the tab we just left.
    const element = nav.current;
    if (element && document.activeElement?.parentElement === element) {
      element.querySelector<HTMLButtonElement>(':scope > button[aria-current=page]:enabled')?.focus({ preventScroll: true });
    }
  }, [nav, selected]);
  return <nav ref={nav} aria-label={label} className={['catalog-tabs rail-track', className].filter(Boolean).join(' ')} onKeyDown={moveAlongRow}>{children}</nav>;
}

export function CatalogRail({ shape, children, count, files, toolbar }: {
  shape?: SourceCardShape; children: ReactNode; count: number; files?: boolean;
  toolbar?: { label: string; current: number };
}) {
  const t = useMessages(), track = useRef<HTMLElement>(null);
  const current = toolbar?.current;
  const attach = useCallback((element: HTMLElement | null) => { track.current = element; }, []);
  const previous = useRef<HTMLButtonElement>(null), next = useRef<HTMLButtonElement>(null);
  const drag = useRef<ReturnType<typeof bindRailDrag>>(undefined);
  useLayoutEffect(() => {
    const element = track.current!;
    function updateEdges() {
      const { hasPrev, hasNext } = feather(element);
      const state = current === undefined ? 'hidden' : 'disabled';
      previous.current![state] = !hasPrev;
      next.current![state] = !hasNext;
    }
    function measure() {
      if (current !== undefined) {
        const item = element.querySelector(':scope > button:is(:focus-visible, [data-gamepad] :focus)') ??
          element.children[Math.max(0, current)];
        if (item) revealRailItem(element, item, true);
      }
      updateEdges();
      if (current !== undefined) return;
      const first = files ? element : element.firstElementChild?.querySelector('.card-art, .cast-avatar, .extra-thumb, img, .icon') ?? element.firstElementChild;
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
  }, [shape, count, files, current]);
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
  function paddle(direction: -1 | 1) {
    const ref = direction < 0 ? previous : next;
    const label = t(direction < 0 ? 'home:previous' : 'home:next');
    const icon = direction < 0 ? 'chevron-left' : 'chevron-right';
    const onClick = () => page(direction);
    return toolbar ? <IconButton ref={ref} icon={icon} label={label} tabIndex={-1} onClick={onClick} /> :
      <button hidden ref={ref} className="rail-paddle" aria-label={label} onClick={onClick}><Icon name={icon} /></button>;
  }
  return <div className="catalog-rail">
    {toolbar ? <div className="rail-heading"><h2>{toolbar.label}</h2>{paddle(-1)}{paddle(1)}</div> : paddle(-1)}
    {files ? <MediaFileList ref={attach} className="rail-track">{children}</MediaFileList> :
      <div ref={attach} className={shape ? 'rail-track home-strip' : 'rail-track'} data-shape={shape}
        role={toolbar ? 'toolbar' : undefined} aria-label={toolbar?.label} onKeyDown={moveAlongRow}>{children}</div>}
    {!toolbar && paddle(1)}
  </div>;
}
