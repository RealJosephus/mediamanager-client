import type { ConnectionSlot } from '@mediamanager/host-core';
import { sourceRank } from '@mediamanager/app-state/accounts';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { Modal } from './modal';
import './source-order.css';

export function SourceOrder({ slots, preferred, busy, error, move, close }: {
  slots: readonly ConnectionSlot[]; preferred?: string; busy: boolean; error?: string;
  move(id: string, delta: number): void; close(): void;
}) {
  const t = useMessages();
  const [drag, setDrag] = useState<{ pointer: number; from: number; to: number }>();
  const moved = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (busy) return;
    const button = moved.current;
    moved.current = null;
    // Reordering a keyed row can detach the focused control. Keep repeat
    // keyboard moves on the same account without overriding a later Tab.
    if (button?.isConnected && (document.activeElement === button || document.activeElement === document.body)) {
      button.focus({ preventScroll: true });
      button.closest('li')?.scrollIntoView({ block: 'nearest' });
    }
  }, [busy, slots]);
  return <Modal title={t('library:reorderSources')} className="source-order" onCancel={close} dismissOnBackdrop>
    <ol aria-live="polite" aria-busy={busy}>
      {slots.map((slot, index) => {
        const detail = [slot.username, slot.slotId === preferred && t('home:preferred'),
          slot.isApiKeyAdmin && t('home:admin')].filter(Boolean).join(' · ');
        const shift = (delta: number) => {
          if (busy || !delta || index + delta < 0 || index + delta >= slots.length) return;
          const focused = document.activeElement;
          moved.current = !drag && focused instanceof HTMLButtonElement &&
            focused.closest('.source-order li')?.getAttribute('data-index') === String(index) ? focused : null;
          move(slot.slotId, delta);
        };
        return <li key={slot.slotId} data-index={index} data-dragging={drag?.from === index || undefined}
          data-drop={drag && drag.to === index && drag.from !== index ? (drag.from < index ? 'after' : 'before') : undefined}
          onKeyDown={event => {
            if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            shift(event.key === 'ArrowUp' ? -1 : 1);
          }}>
          <span data-reorder-handle="" aria-hidden="true" onPointerDown={event => {
            if (busy || !event.isPrimary || event.button) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setDrag({ pointer: event.pointerId, from: index, to: index });
          }} onPointerMove={event => {
            if (!drag || drag.pointer !== event.pointerId) return;
            const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.source-order li');
            const to = target ? Number(target.dataset.index) : index;
            if (to !== drag.to) setDrag({ ...drag, to });
          }} onPointerUp={event => {
            if (drag?.pointer === event.pointerId) shift(drag.to - index);
            setDrag(undefined);
          }} onLostPointerCapture={() => setDrag(undefined)}><Icon name="menu" size={16} /></span>
          <bdi dir="ltr" className="source-number">{sourceRank(index)}</bdi>
          <div><bdi>{slot.serverName}</bdi>{detail && <small><bdi>{detail}</bdi></small>}</div>
          <IconButton icon="up" label={t('library:moveUp')} aria-disabled={busy || index === 0} onClick={() => shift(-1)} />
          <IconButton icon="down" label={t('library:moveDown')} aria-disabled={busy || index === slots.length - 1} onClick={() => shift(1)} />
        </li>;
      })}
    </ol>
    {error && <p role="alert">{error}</p>}
    <footer><button type="button" className="primary" onClick={close}>{t('common:done')}</button></footer>
  </Modal>;
}
