import { useState } from 'react';

/** The sheet must leave gestures on this handle to the list. Keyboard moves use the row's buttons. */
export function useListReorder(disabled: boolean, scroll?: (y: number) => void) {
  const [drag, setDrag] = useState<{ pointer: number; from: number; to: number }>();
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
        scroll?.(event.clientY);
        const handle = event.currentTarget;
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
  return { row, handle, dragging: !!drag };
}
