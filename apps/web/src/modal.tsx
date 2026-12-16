import { visibleHeight } from './window-appearance';
import { useBackAction, type BackLayer } from '@mediamanager/app-state/back-stack';
import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

// Native modal dialogs participate in the top layer even inside a clipped or full-screen player.
export function useModal(ref: RefObject<HTMLDialogElement | null>, trigger?: RefObject<HTMLElement | null>, visible = true,
  layer: BackLayer = 'modal', depth = 1, systemDismiss?: () => void) {
  useBackAction(layer, visible ? input => {
    const dialog = ref.current;
    if (!dialog?.open) return;
    if (input === 'system' && systemDismiss) return systemDismiss();
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  } : undefined, depth);
  useLayoutEffect(() => {
    if (!visible) return;
    const dialog = ref.current!;
    const doc = dialog.ownerDocument;
    const byPad = doc.documentElement.hasAttribute('data-gamepad');
    const opener = byPad && doc.activeElement !== doc.body ? doc.activeElement : trigger?.current ?? doc.activeElement;
    // Measure before the first dialog locks scrolling. Nested menus share its gutter.
    if (!doc.querySelector('dialog[open]')) {
      doc.documentElement.toggleAttribute('data-preserve-gutter', (doc.defaultView?.innerWidth ?? 0) > doc.documentElement.clientWidth);
    }
    dialog.showModal();
    const tab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented || (event.target as Element).closest('dialog') !== dialog) return;
      const stops = [...dialog.querySelectorAll<HTMLElement>('button, [href], textarea, input, summary, [tabindex], [contenteditable]')]
        .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.getClientRects().length);
      const first = stops[0], last = stops.at(-1);
      if (!first || !last) { event.preventDefault(); return; }
      if (event.shiftKey ? doc.activeElement === first : doc.activeElement === last) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    };
    dialog.addEventListener('keydown', tab);
    return () => {
      dialog.removeEventListener('keydown', tab);
      dialog.close();
      if (!doc.querySelector('dialog[open]')) doc.documentElement.removeAttribute('data-preserve-gutter');
      if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
      const restore = () => {
        if (opener.isConnected && (doc.activeElement === doc.body || doc.activeElement === dialog)) {
          opener.focus({ preventScroll: true });
        }
      };
      if (!byPad) restore();
      doc.defaultView?.requestAnimationFrame(restore);
    };
  }, [ref, trigger, visible]);
}

export function usePullDown(dismiss: () => void) {
  const drag = useRef<{ id: number; top: number; distance: number } | null>(null);
  function reset(node: HTMLElement) {
    drag.current = null;
    node.style.removeProperty('transform');
  }
  return {
    onPointerDown(event: React.PointerEvent<HTMLElement>) {
      const node = event.currentTarget;
      if (!event.isPrimary || event.button || node.dataset.sheet !== 'true' || node.dataset.side === 'center') return;
      const target = event.target as Element;
      const handle = target.closest('[data-handle]');
      const scroller = target.closest('[data-scroll]');
      if (!handle && (!scroller || scroller.scrollTop > 0 || event.pointerType === 'mouse')) return;
      drag.current = { id: event.pointerId, top: event.clientY, distance: 0 };
    },
    onPointerMove(event: React.PointerEvent<HTMLElement>) {
      const start = drag.current, node = event.currentTarget;
      if (!start || start.id !== event.pointerId) return;
      const dy = event.clientY - start.top;
      if (!start.distance && dy < -4) { reset(node); return; }
      if (!start.distance && dy < 6) return;
      if (!node.hasPointerCapture(event.pointerId)) node.setPointerCapture(event.pointerId);
      start.distance = Math.max(0, dy);
      if (!document.documentElement.hasAttribute('data-reduced-motion')) node.style.transform = 'translateY(' + start.distance + 'px)';
    },
    onPointerCancel(event: React.PointerEvent<HTMLElement>) { reset(event.currentTarget); },
    onPointerUp(event: React.PointerEvent<HTMLElement>) {
      const start = drag.current, node = event.currentTarget;
      if (!start || start.id !== event.pointerId) return;
      reset(node);
      if (start.distance >= node.offsetHeight * .3) dismiss();
    },
  };
}

export function Modal({ title, alert, children, onCancel, className = '', hideTitle = false, polarity, dismissOnBackdrop }: {
  title: string; alert?: boolean; children: ReactNode; onCancel(): void; className?: string;
  hideTitle?: boolean; polarity?: 'dark' | 'light'; dismissOnBackdrop?: boolean | (() => void);
}) {
  const id = useId(), ref = useRef<HTMLDialogElement>(null);
  const outside = useRef(false);
  useModal(ref, undefined, true, alert ? 'confirmation' : 'modal');
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const viewport = window.visualViewport;
    function resize() {
      const height = visibleHeight(window);
      dialog.style.setProperty('--visible-height', height + 'px');
      dialog.style.top = (viewport?.offsetTop ?? 0) + 'px';
      dialog.style.bottom = Math.max(0, window.innerHeight - (viewport?.offsetTop ?? 0) - height) + 'px';
    }
    resize();
    window.addEventListener('host-insets-changed', resize);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    return () => {
      window.removeEventListener('host-insets-changed', resize);
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    };
  }, []);
  return <dialog onToggle={event => event.stopPropagation()} ref={ref} role={alert ? 'alertdialog' : 'dialog'} aria-modal="true"
    aria-labelledby={hideTitle ? undefined : id} aria-label={hideTitle ? title : undefined}
    data-theme={polarity} data-polarity={polarity}
    className={'modal ' + className}
    onPointerDown={event => {
      outside.current = false;
      if (!dismissOnBackdrop || event.button || event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      outside.current = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    }}
    onClick={event => {
      if (outside.current && event.target === event.currentTarget) {
        if (typeof dismissOnBackdrop === 'function') dismissOnBackdrop(); else onCancel();
      }
      outside.current = false;
    }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); onCancel();
      }
    }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onCancel(); }}>
    {!hideTitle && <h2 id={id}>{title}</h2>}
    {children}
  </dialog>;
}
