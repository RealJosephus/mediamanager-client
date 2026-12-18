import type { ConnectionSlot } from '@mediamanager/host-core';
import { SourceSummary } from './source-summary';
import { observeScrollEdges } from './anchored-panel';
import { useMessages } from '@mediamanager/i18n/react';
import { useId, useLayoutEffect, useRef } from 'react';
import { useListReorder } from './list-reorder';
import { IconButton } from './library-heading';
import { Modal } from './modal';
import './source-order.css';

export function SourceOrder({ slots, preferred, busy, error, move, close }: {
  slots: readonly ConnectionSlot[]; preferred?: string; busy: boolean; error?: string;
  move(id: string, delta: number): void; close(): void;
}) {
  const t = useMessages(), id = useId();
  const reorder = useListReorder(busy);
  const firstMove = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if (list.current) return observeScrollEdges(list.current);
  }, [slots.length]);
  useLayoutEffect(() => { firstMove.current?.focus({ preventScroll: true }); }, []);
  return <Modal title={t('library:reorderSources')} className="source-order" onCancel={close} dismissOnBackdrop>
    <ol ref={list} data-scroll="" aria-live="polite" aria-busy={busy}>
      {slots.map((slot, index) => {
        const shift = (delta: number) => {
          if (busy || !delta || index + delta < 0 || index + delta >= slots.length) return;
          reorder.rememberFocus(index);
          move(slot.slotId, delta);
        };
        return <li key={slot.slotId} {...reorder.row(index)}
          onKeyDown={event => {
            if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            shift(event.key === 'ArrowUp' ? -1 : 1);
          }}>
          {reorder.handle(index, to => shift(to - index))}
          <SourceSummary slot={slot} index={index} preferred={preferred} id={id + index} />
          <IconButton icon="up" label={t('library:moveUp')} aria-describedby={id + index} aria-keyshortcuts="Alt+ArrowUp"
            tabIndex={index === 0 ? -1 : undefined} aria-disabled={busy || index === 0} onClick={() => shift(-1)} />
          <IconButton ref={index === 0 ? firstMove : undefined} icon="down" label={t('library:moveDown')} aria-describedby={id + index} aria-keyshortcuts="Alt+ArrowDown"
            tabIndex={index === slots.length - 1 ? -1 : undefined} aria-disabled={busy || index === slots.length - 1} onClick={() => shift(1)} />
        </li>;
      })}
    </ol>
    {error && <p role="alert">{error}</p>}
    <footer><button type="button" className="primary" onClick={close}>{t('common:done')}</button></footer>
  </Modal>;
}
