import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icon';

const reveal = 76;

export function HistorySwipe({ children, label, remove }: { children: ReactNode; label: string; remove(): void }) {
  const host = useRef<HTMLDivElement>(null);
  const start = useRef<{ id: number; x: number; y: number; direction: number; dragging: boolean }>(undefined);
  const suppress = useRef(false);
  const [open, setOpen] = useState(false);
  const close = () => {
    start.current = undefined;
    host.current?.style.removeProperty('--swipe-x');
    host.current?.removeAttribute('data-dragging');
    host.current?.removeAttribute('data-commit');
    setOpen(false);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (!host.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation(); event.preventDefault();
      host.current?.querySelector<HTMLElement>('.record-open,[role=option]')?.focus({ preventScroll: true });
      close();
    };
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);
  function distance(x: number) {
    const press = start.current!;
    return Math.max(0, (open ? reveal : 0) + (press.x - x) * press.direction);
  }
  function threshold() { return Math.max(120, host.current!.clientWidth * .6); }
  return <div ref={host} className="history-swipe" data-open={open || undefined}
    onPointerDown={event => {
      suppress.current = false;
      if (event.button || !event.isPrimary || (event.target as Element).closest('.record-more,.record-actions,.swipe-delete')) return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false,
        direction: getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1 };
    }}
    onPointerMove={event => {
      const press = start.current;
      if (!press || press.id !== event.pointerId || !(event.buttons & 1)) return;
      const node = event.currentTarget;
      if (!press.dragging) {
        const dx = Math.abs(event.clientX - press.x), dy = Math.abs(event.clientY - press.y);
        if (dx < 9 && dy < 9) return;
        if (dx < dy * 1.4 || !distance(event.clientX) && !open) {
          suppress.current = true;
          start.current = undefined;
          return;
        }
        node.setPointerCapture(press.id);
        press.dragging = suppress.current = true;
        node.setAttribute('data-dragging', '');
      }
      const offset = Math.min(node.clientWidth, distance(event.clientX));
      node.style.setProperty('--swipe-x', -offset * press.direction + 'px');
      node.toggleAttribute('data-commit', offset >= threshold());
    }}
    onPointerCancel={close}
    onLostPointerCapture={event => { if (event.target === event.currentTarget && start.current?.id === event.pointerId) close(); }}
    onPointerUp={event => {
      const press = start.current;
      if (!press || press.id !== event.pointerId) return;
      const offset = distance(event.clientX);
      start.current = undefined;
      if (!press.dragging) return;
      close();
      if (offset >= threshold()) remove();
      else if (offset >= reveal / 2) setOpen(true);
    }}
    onClickCapture={event => {
      if (event.detail && (suppress.current || open && !(event.target as Element).closest('.swipe-delete'))) {
        event.preventDefault(); event.stopPropagation();
        if (!suppress.current) close();
        suppress.current = false;
      }
    }}>
    <button className="swipe-delete" type="button" disabled={!open} aria-hidden={!open} aria-label={label}
      onClick={() => { close(); remove(); }}><Icon name="trash" size={18} />{label}</button>
    {children}
  </div>;
}
