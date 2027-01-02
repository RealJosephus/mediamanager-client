import { fitViewport, visibleHeight } from './window-appearance';
import { focusAndReveal } from './gamepad-navigation';
import { LibraryHeading } from './library-heading';
import { observePanelSize, observeScrollEdges } from './anchored-panel';
import { useBackAction, type BackLayer } from '@mediamanager/app-state/back-stack';
import { useMessages } from '@mediamanager/i18n/react';
import { bindSheetGesture } from './sheet-gesture';
import { useEffectEvent, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';

// Native modal dialogs participate in the top layer even inside a clipped or full-screen player.
export function useModal(ref: RefObject<HTMLDialogElement | null>, trigger?: RefObject<HTMLElement | null>, visible = true,
  layer: BackLayer = 'modal', depth = 1, systemDismiss?: () => void | Promise<void>) {
  const close = (system: boolean) => {
    const dialog = ref.current;
    if (!dialog?.open) return;
    if (system && systemDismiss) return systemDismiss();
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  };
  useBackAction(layer, visible ? input => close(input === 'system') : undefined, depth);
  const dismiss = useEffectEvent(() => close(true));
  // A responsive toolbar can replace its trigger while the dialog is open.
  // Reopening the dialog on that change would discard the focused row.
  const currentTrigger = useEffectEvent(() => trigger?.current);
  useLayoutEffect(() => {
    if (visible && ref.current && layer !== 'confirmation') return bindSheetGesture(ref.current, dismiss);
  }, [ref, visible, layer, depth]);
  useLayoutEffect(() => {
    if (!visible) return;
    const dialog = ref.current!;
    const doc = dialog.ownerDocument;
    const win = doc.defaultView!, width = win.innerWidth, height = visibleHeight(win);
    const byPad = doc.documentElement.hasAttribute('data-gamepad');
    const origin = byPad && doc.activeElement !== doc.body ? doc.activeElement : currentTrigger() ?? doc.activeElement;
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
      // The toolbar may have moved the same action into another row while the dialog was open.
      const opener = origin?.isConnected && origin.getClientRects().length ? origin : currentTrigger() ?? origin;
      if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
      // On a pointer press WebKit may restore the parent dialog itself instead of its trigger.
      const parent = opener.closest('dialog');
      const restore = () => {
        if (opener.isConnected && (doc.activeElement === doc.body || doc.activeElement === dialog || doc.activeElement === parent)) {
          // A responsive layout can hide the opener while the child dialog is open.
          if (opener.getClientRects().length) opener.focus({ preventScroll: true });
          else if (parent?.open) {
            const targets = parent.querySelectorAll<HTMLElement>('[data-focus-fallback]:not(:disabled)');
            [...targets].find(target => target.getClientRects().length)?.focus();
          }
        }
      };
      if (!byPad) restore();
      win.requestAnimationFrame(() => {
        restore();
        // A rotation can move the opener several rows away while the page is inert.
        if (doc.activeElement === opener && (width !== win.innerWidth || height !== visibleHeight(win))) focusAndReveal(opener);
      });
    };
  }, [ref, visible]);
}

/** Keep a connection error with its input when the keyboard leaves only part of the form visible. */
export function revealFormControl(field: Element) {
  const body = field.closest<HTMLElement>('dialog[data-scroll-heading]') ??
    field.closest<HTMLElement>('.connection-step-content, .connection-body');
  const hint = field.getAttribute('aria-describedby');
  const error = body && hint && field.ownerDocument.getElementById(hint);
  if (!body || !error || !body.contains(error) || !field.matches('[aria-invalid=true]')) {
    field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return;
  }
  const view = body.getBoundingClientRect(), input = field.getBoundingClientRect(), end = error.getBoundingClientRect().bottom;
  const label = field instanceof HTMLInputElement && field.labels?.[0];
  const start = label && end - label.getBoundingClientRect().top <= view.height ? label.getBoundingClientRect().top : input.top;
  if (view.height && (start < view.top || end > view.bottom)) {
    const inset = Math.max(0, (view.height - (end - start)) / 2);
    body.scrollTop += (start - view.top - inset) * body.offsetHeight / view.height;
  }
}

export function fitDialog(dialog: HTMLDialogElement, sheetBelow?: number,
  header = dialog.querySelector<HTMLElement>(':scope[data-navigation] > .library-page-head')) {
  const release = fitViewport(dialog, sheetBelow);
  const stop = observePanelSize(() => {
    if (header) dialog.style.setProperty('--modal-heading-height', header.offsetHeight + 'px');
    // A tall keyboard can leave less room below the address than a single
    // labelled field. Keep one scroll container, including the heading then.
    if (header && dialog.classList.contains('mm-connect-wizard')) {
      dialog.toggleAttribute('data-scroll-heading', dialog.hasAttribute('data-short') &&
        dialog.clientHeight - header.offsetHeight < 88);
    }
    const focused = dialog.ownerDocument.activeElement;
    if (focused?.closest('dialog') !== dialog || header?.contains(focused)) return;
    // Forms with custom headers can shrink around the keyboard after focus has already moved.
    if (focused.matches('input, textarea, [contenteditable=true]') || header && focused.matches(':focus-visible, [data-gamepad] :focus')) {
      revealFormControl(focused);
    }
  }, dialog, header);
  return () => { stop(); release(); };
}

type ConfirmAction = { label: string; run(): void; disabled?: boolean; danger?: boolean };

export function Confirmation({ title, children, onCancel, cancelLabel, action, alternative, busy, dismissOnBackdrop, className = '' }: {
  title: string; children?: ReactNode; onCancel(): void; cancelLabel?: string; action: ConfirmAction;
  alternative?: ConfirmAction; busy?: boolean; dismissOnBackdrop?: boolean; className?: string;
}) {
  const t = useMessages(), description = useId();
  const body = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  // showModal can focus an overflowing description before it reaches the first button.
  useLayoutEffect(() => { cancelButton.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => observeScrollEdges(body.current!, true), []);
  const cancel = () => { if (!busy) onCancel(); };
  function button(item: ConfirmAction, primary = false) {
    return <button type="button" className={primary && !item.danger ? 'primary' : 'secondary'} data-danger={item.danger || undefined}
      disabled={busy || item.disabled} onClick={() => item.run()}><span>{item.label}</span></button>;
  }
  return <Modal alert hideTitle title={title} className={(alternative ? 'confirmation has-alternative ' : 'confirmation ') + className} onCancel={cancel}
    describedBy={children ? description : undefined} dismissOnBackdrop={dismissOnBackdrop}>
    <div ref={body} className="confirmation-body" data-scroll="">
      <h2>{title}</h2>
      {children && <div className="confirmation-details" id={description}>{children}</div>}
    </div>
    <footer className="dialog-actions" onKeyDown={event => {
      const list = body.current;
      if (!list || list.tabIndex < 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const step = Math.max(1, list.clientHeight - 24);
      switch (event.key) {
        case 'PageDown': list.scrollTop += step; break;
        case 'PageUp': list.scrollTop -= step; break;
        case 'Home': list.scrollTop = 0; break;
        case 'End': list.scrollTop = list.scrollHeight; break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }}>
      <button ref={cancelButton} type="button" className="secondary" disabled={busy} onClick={cancel}><span>{cancelLabel ?? t('common:cancel')}</span></button>
      {alternative && button(alternative)}
      {button(action, true)}
    </footer>
  </Modal>;
}

export function DiscardChanges({ onCancel, discard }: { onCancel(): void; discard(): void }) {
  const t = useMessages();
  return <Confirmation title={t('workspace:discardQuestion')} onCancel={onCancel} cancelLabel={t('admin:stay')}
    action={{ label: t('catalog:discardChanges'), run: discard, danger: true }} />;
}

/** A single field with inline feedback. Leave credentials and signed URLs in the input until submission. */
export function InputPrompt({ children, action, onSubmit, onCancel, className = '', ...props }: ComponentProps<typeof Modal> & {
  action: ReactNode; onSubmit(field: HTMLInputElement): void;
}) {
  const t = useMessages(), [filled, setFilled] = useState(false);
  return <Modal {...props} className={'input-prompt ' + className} onCancel={onCancel}>
    <form className="connection-form" noValidate onChange={event => {
      if (event.target instanceof HTMLInputElement) setFilled(!!event.target.value);
    }} onSubmit={event => {
      event.preventDefault();
      const field = event.currentTarget.querySelector('input');
      if (field?.value) onSubmit(field);
    }}>
      {children}
      <div className="login-actions">
        <button type="button" className="secondary" onClick={onCancel}>{t('common:cancel')}</button>
        <button type="submit" className="primary" disabled={!filled}>{action}</button>
      </div>
    </form>
  </Modal>;
}

export function Modal({ title, alert, children, onCancel, className = '', hideTitle = false, navigation, polarity, dismissOnBackdrop, describedBy }: {
  title: string; alert?: boolean; children: ReactNode; onCancel(): void; className?: string;
  describedBy?: string;
  navigation?: Pick<ComponentProps<typeof LibraryHeading>, 'ref' | 'subtitle' | 'cover' | 'heading'> & {
    label?: string;
    icon: 'back' | 'close'; disabled?: boolean; buttonRef?: RefObject<HTMLButtonElement | null>; actions?: ReactNode;
  };
  hideTitle?: boolean; polarity?: 'dark' | 'light'; dismissOnBackdrop?: boolean | (() => void);
}) {
  const id = useId(), ref = useRef<HTMLDialogElement>(null);
  const outside = useRef(false);
  useModal(ref, undefined, true, alert ? 'confirmation' : 'modal');
  useLayoutEffect(() => fitDialog(ref.current!), []);
  return <dialog onToggle={event => event.stopPropagation()} ref={ref} role={alert ? 'alertdialog' : 'dialog'} aria-modal="true"
    aria-labelledby={hideTitle ? undefined : id} aria-label={hideTitle ? title : undefined} aria-describedby={describedBy}
    data-theme={polarity} data-polarity={polarity} data-navigation={navigation?.icon}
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
      if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
        event.preventDefault(); event.stopPropagation(); onCancel();
      }
    }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onCancel(); }}>
    {!hideTitle && (navigation ? <LibraryHeading dialog id={id} ref={navigation.ref} title={title}
      cover={navigation.cover} subtitle={navigation.subtitle} heading={navigation.heading}
      action={{ icon: navigation.icon, label: navigation.label, ref: navigation.buttonRef, disabled: navigation.disabled, run: onCancel }}>
      {navigation.actions}
    </LibraryHeading> : <h2 id={id}>{title}</h2>)}
    {children}
  </dialog>;
}
