import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { focusAndReveal } from './gamepad-navigation';

interface Point {
  trigger: HTMLElement;
  card?: string;
  row?: string;
  index: number;
  top: number;
  viewportHeight: number;
  left?: number;
}

const cards = (parent: Element) => [...parent.querySelectorAll<HTMLElement>('[data-item-key]')];
const available = (node: HTMLElement) => !node.matches(':disabled') && node.getClientRects().length > 0;

/** Keep the mounted route and its filters. Use stable keys when a refresh replaces the original DOM node. */
export function RetainedPage({ active, covered, children, className }: {
  active: boolean; covered?: boolean; children: ReactNode; className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null), position = useRef(0), target = useRef<Point>(undefined);
  const seen = useRef(false);
  // A detail overlay leaves the page visible. Freeze its anchor while playback refreshes the cards.
  const foreground = active && !covered;

  useLayoutEffect(() => {
    const root = ref.current;
    if (!foreground || !root) return;
    let observer: MutationObserver | undefined;
    function remember(event: Event) {
      const node = event.target instanceof Element && event.target.closest<HTMLElement>('button, input, [tabindex], a');
      if (!node || !root || !root.contains(node) || node.closest('dialog') || !available(node)) return;
      observer?.disconnect();
      const row = node.closest<HTMLElement>('[data-row-key]');
      const item = node.closest('.media-card')?.querySelector<HTMLElement>('[data-item-key]') ?? node;
      target.current = { trigger: node, top: node.getBoundingClientRect().top, viewportHeight: innerHeight, card: item.dataset.itemKey,
        row: row?.dataset.rowKey, index: item.dataset.itemKey ? cards(row ?? root).indexOf(item) : -1,
        left: row?.querySelector<HTMLElement>('.home-strip')?.scrollLeft };
      position.current = window.scrollY;
    }
    function scroll() {
      if (!root?.getClientRects().length) return;
      // Scrolling after the last click moves its anchor with the content.
      if (target.current) target.current.top += position.current - window.scrollY;
      position.current = window.scrollY;
    }
    function focusVisibleCard() {
      if (!root) return false;
      const style = getComputedStyle(root);
      const top = parseFloat(style.getPropertyValue('--bar-height')) || 48;
      const bottom = innerHeight - (parseFloat(style.getPropertyValue('--bottom-nav')) || 0);
      for (const card of root.querySelectorAll<HTMLElement>('.card-link:enabled')) {
        const rect = card.getBoundingClientRect();
        if (rect.height && rect.top >= top && rect.top < bottom && rect.left < innerWidth && rect.right > 0) {
          card.focus({ preventScroll: true });
          return true;
        }
      }
      return false;
    }
    function restore() {
      const point = target.current;
      if (!root || !point || !root.getClientRects().length) return;
      const row = point.row && [...root.querySelectorAll<HTMLElement>('[data-row-key]')].find(item => item.dataset.rowKey === point.row);
      const region = row || root;
      const choices = point.card ? cards(region).filter(available) : [];
      let node = root.contains(point.trigger) && available(point.trigger) ? point.trigger : choices.find(item => item.dataset.itemKey === point.card);
      if (!node && root.querySelector('[aria-busy="true"], .skeleton-row, .skeleton-card')) return;
      if (!node && point.index >= 0 && (!point.row || row)) node = choices[Math.min(point.index, choices.length - 1)];
      if (!node) node = region.querySelector<HTMLElement>('h2, h1, .catalog-heading button') ??
        document.querySelector<HTMLElement>('.home-bar [aria-current=page], .home-bar button') ?? undefined;
      if (!node || !available(node)) return;
      observer?.disconnect();
      // Judge the old anchor in its original viewport. The user may have rotated the device in details.
      if ((point.top + node.offsetHeight <= 0 || point.top >= point.viewportHeight) && focusVisibleCard()) return;
      const strip = row && row.querySelector<HTMLElement>('.home-strip');
      if (strip && point.left !== undefined) strip.scrollLeft = point.left;
      if (node.matches('h1,h2')) node.tabIndex = -1;
      window.scrollBy(0, node.getBoundingClientRect().top - point.top);
      if (point.card || node.matches('.card-link')) focusAndReveal(node);
      else node.focus({ preventScroll: true });
    }
    if (seen.current) {
      window.scrollTo(0, position.current);
      if (target.current) {
        observer = new MutationObserver(restore);
        observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy', 'disabled', 'hidden'] });
        restore();
      } else if (document.activeElement === document.body && !(position.current && focusVisibleCard())) {
        const fallback = root.querySelector<HTMLElement>('.catalog-heading button') ??
          root.closest('.home-shell')?.querySelector<HTMLElement>('.home-bar [aria-current=page]');
        fallback?.focus({ preventScroll: true });
      }
    } else {
      seen.current = true;
      if (!root.closest('[hidden]')) window.scrollTo(0, 0);
    }
    root.addEventListener('focusin', remember, true);
    root.addEventListener('click', remember, true);
    window.addEventListener('scroll', scroll, { passive: true });
    return () => {
      observer?.disconnect();
      root.removeEventListener('focusin', remember, true);
      root.removeEventListener('click', remember, true);
      window.removeEventListener('scroll', scroll);
    };
  }, [foreground]);
  return <div ref={ref} className={className} hidden={!active} inert={!active}>{children}</div>;
}
