import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './library-heading';
import { MoreActions, type MenuAction } from './selection-controls';

// Resolve the actual scroll area once. Some lists scroll inside a sheet, others
// share a scroller with a sticky header and controls below the last row.
function listScroller(node: HTMLElement | null) {
  for (; node; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return node;
    if (node instanceof HTMLDialogElement) break;
  }
}

function trackRow(handle: HTMLElement, pointer: number, from: number, preview: (to: number) => void, cancel: () => void) {
  const list = handle.closest('ol')!, panel = listScroller(list);
  let frame = 0, last = 0, x = 0, y = 0, to = from;
  function hit() {
    const point = handle.ownerDocument.elementFromPoint(x, y);
    let row = point?.closest<HTMLElement>('[data-reorder-row]');
    // At the end, a finger over the scroller's bottom padding still points at
    // the last item. Don't extend that target over other controls or outside.
    if (point === panel && panel && panel !== list) {
      const bounds = list.getBoundingClientRect();
      if (x >= bounds.left && x <= bounds.right && y >= bounds.bottom && y - bounds.bottom <= 44) {
        row = list.querySelector<HTMLElement>(':scope > [data-reorder-row]:last-child');
      }
    }
    return row?.parentElement === list ? Number(row.dataset.reorderRow) : from;
  }
  function update() {
    const target = hit();
    if (target !== to) { to = target; preview(to); }
  }
  function tick(now: number) {
    frame = 0;
    if (!panel) return;
    if (!handle.isConnected || !handle.hasPointerCapture(pointer)) { cancel(); return; }
    const bounds = panel.getBoundingClientRect(), rows = list.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    const style = getComputedStyle(panel);
    const top = bounds.top + (parseFloat(style.scrollPaddingTop) || 0);
    const bottom = bounds.bottom - (parseFloat(style.scrollPaddingBottom) || 0);
    const edge = Math.min(64, (bottom - top) / 3);
    if (edge <= 0) return;
    const direction = y < top + edge && (panel === list || rows.top < top) ? -1
      : y > bottom - edge && (panel === list || rows.bottom > bottom) ? 1 : 0;
    if (!direction) return;
    const distance = direction < 0 ? y - top : bottom - y;
    const speed = 80 + 560 * Math.min(1, 1 - distance / edge);
    const before = panel.scrollTop;
    panel.scrollTop += direction * Math.max(1, speed * Math.min(40, now - last) / 1000);
    if (before === panel.scrollTop) return;
    // A stationary finger keeps receiving new rows as the list moves under it.
    update();
    last = now;
    frame = requestAnimationFrame(tick);
  }
  window.addEventListener('blur', cancel);
  panel?.addEventListener('scroll', update);
  return {
    handle, pointer,
    move(clientX: number, clientY: number) {
      x = clientX; y = clientY;
      update();
      if (panel && !frame) { last = performance.now(); frame = requestAnimationFrame(tick); }
    },
    stop() {
      window.removeEventListener('blur', cancel);
      panel?.removeEventListener('scroll', update);
      cancelAnimationFrame(frame);
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
      return to;
    },
  };
}

/** The sheet must leave gestures on this handle to the list. Keyboard moves use the row's buttons. */
export function useListReorder(disabled: boolean) {
  const [drag, setDrag] = useState<{ from: number; to: number }>();
  const tracking = useRef<ReturnType<typeof trackRow>>(undefined);
  function finish() {
    const current = tracking.current;
    tracking.current = undefined;
    setDrag(undefined);
    return current?.stop();
  }
  useLayoutEffect(() => () => { tracking.current?.stop(); }, []);
  const restore = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (tracking.current && (disabled || !tracking.current.handle.isConnected)) finish();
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
        if (disabled || event.button || !event.isPrimary || tracking.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const preview = (to: number) => setDrag({ from: index, to });
        tracking.current = trackRow(event.currentTarget, event.pointerId, index, preview, finish);
        preview(index);
      }}
      onPointerMove={event => {
        const current = tracking.current;
        if (current?.pointer === event.pointerId) current.move(event.clientX, event.clientY);
      }}
      onPointerUp={event => {
        if (tracking.current?.pointer !== event.pointerId) return;
        const to = finish();
        if (!disabled && drag?.from === index && to != null && to !== index) move(to);
      }}
      onPointerCancel={event => { if (tracking.current?.pointer === event.pointerId) finish(); }}
      onLostPointerCapture={event => { if (tracking.current?.pointer === event.pointerId) finish(); }}>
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

export function ListItemTools({ title, move, play, cast, edit, add, remove, disabled, children }: {
  title: string; move?: { up?: () => void; down?: () => void; labels?: [string, string] };
  play?(): void; cast?(): void; edit?: MenuAction; add?: MenuAction; remove?: { label: string; run(): void }; disabled?: boolean; children?: ReactNode;
}) {
  const t = useMessages();
  const actions: MenuAction[] = [];
  if (play) actions.push({ icon: 'play', label: t('library:playFromHere'), run: play });
  if (cast) actions.push({ icon: 'tv', label: t('library:cast'), run: cast });
  if (edit) actions.push(edit);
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
