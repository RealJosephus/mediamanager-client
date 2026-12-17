import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './library-heading';
import { MoreActions, type MenuAction } from './selection-controls';

export function scrollMediaList(y: number, handle: HTMLElement) {
  const panel = handle.closest<HTMLElement>('dialog, [data-reorder-scroll]');
  if (!panel) return;
  const rect = panel.getBoundingClientRect();
  const top = Math.max(rect.top, panel.querySelector('.library-page-head')?.getBoundingClientRect().bottom ?? rect.top);
  if (y < top + 24) panel.scrollBy(0, -24);
  else if (y > rect.bottom - 72) panel.scrollBy(0, 24);
}

/** The sheet must leave gestures on this handle to the list. Keyboard moves use the row's buttons. */
export function useListReorder(disabled: boolean, scroll?: typeof scrollMediaList) {
  const [drag, setDrag] = useState<{ pointer: number; from: number; to: number }>();
  const restore = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (disabled) return;
    restore.current?.();
    restore.current = null;
  });
  // A save can disable a control or detach its keyed row. Follow the item
  // or its neighbour without stealing focus if the user has since pressed Tab.
  function rememberFocus(index?: number, fallback?: () => HTMLElement | null) {
    const active = document.activeElement;
    if (drag || !active) return;
    const item = active.closest<HTMLElement>('[data-reorder-row]');
    const list = item?.parentElement;
    if (index !== undefined && item?.dataset.reorderRow !== String(index)) return;
    restore.current = () => {
      if (document.activeElement !== active && document.activeElement !== document.body) return;
      const neighbour = list && index !== undefined ? list.children.item(index) ?? list.lastElementChild : null;
      const target = item?.isConnected ? item : neighbour;
      const button = active instanceof HTMLButtonElement && !active.disabled && active.getClientRects().length ? active :
        Array.from(target?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []).find(node => node.getClientRects().length);
      const next = button ?? fallback?.();
      next?.focus({ preventScroll: true });
      (next?.closest('li') ?? next)?.scrollIntoView({ block: 'nearest' });
    };
  }
  function row(index: number) {
    return {
      'data-reorder-row': index,
      'data-dragging': drag?.from === index || undefined,
      'data-drop': drag?.to === index && drag.from !== index ? (drag.from < index ? 'after' : 'before') : undefined,
    };
  }
  function handle(index: number, move: (to: number) => void, title?: string) {
    return <span data-reorder-handle="" aria-hidden="true" title={title}
      onPointerDown={event => {
        if (disabled || event.button || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ pointer: event.pointerId, from: index, to: index });
      }}
      onPointerMove={event => {
        if (drag?.pointer !== event.pointerId || drag.from !== index) return;
        const handle = event.currentTarget;
        scroll?.(event.clientY, handle);
        const target = handle.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-reorder-row]');
        const to = target && target.parentElement === handle.closest('ol') ? Number(target.dataset.reorderRow) : index;
        if (drag.to !== to) setDrag({ ...drag, to });
      }}
      onPointerUp={event => {
        if (drag?.pointer !== event.pointerId) return;
        if (!disabled && drag.from === index && drag.to !== index) move(drag.to);
        setDrag(undefined);
      }}
      onLostPointerCapture={event => { if (drag?.pointer === event.pointerId) setDrag(undefined); }}>
      <svg width="16" height="20" viewBox="0 0 16 20" fill="currentColor">
        {[4, 10, 16].map(y => <g key={y}><circle cx="5" cy={y} r="1.45" /><circle cx="11" cy={y} r="1.45" /></g>)}
      </svg>
    </span>;
  }
  function moves(index: number, count: number, move: (to: number) => void) {
    return {
      up: index ? () => move(index - 1) : undefined,
      down: index < count - 1 ? () => move(index + 1) : undefined,
    };
  }
  return { row, handle, moves, rememberFocus };
}

export function ListItemTools({ title, move, add, remove, disabled, children }: {
  title: string; move?: { up?: () => void; down?: () => void; labels?: [string, string] };
  add?: MenuAction; remove?: { label: string; run(): void }; disabled?: boolean; children?: ReactNode;
}) {
  const t = useMessages();
  const actions: MenuAction[] = [];
  const movable = move?.up || move?.down ? move : undefined;
  if (movable) actions.push(
    { icon: 'up', label: movable.labels?.[0] ?? t('catalog:playlistMoveUp'), run: movable.up },
    { icon: 'down', label: movable.labels?.[1] ?? t('catalog:playlistMoveDown'), run: movable.down },
  );
  if (add) actions.push(add);
  if (remove) actions.push({ icon: 'trash', ...remove, danger: true });
  if (!actions.length) return null;
  return <div className="list-tools" role="group" aria-label={title}>
    {movable && children}
    {actions.map(({ icon, label, run }) => <IconButton key={icon} className="list-action" icon={icon} label={label}
      disabled={disabled || !run} onClick={run} />)}
    <MoreActions title={title} actions={actions} disabled={disabled} className="list-more" />
  </div>;
}
