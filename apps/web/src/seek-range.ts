import { useRef, useState, type ChangeEvent, type PointerEvent } from 'react';

type SeekPointer = PointerEvent<HTMLInputElement>;

export function seekPosition(event: SeekPointer, duration: number) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const view = window.visualViewport;
  const top = view?.offsetTop ?? 0, bottom = top + (view?.height ?? window.innerHeight);
  if (!bounds.width || event.clientY <= top || event.clientY >= bottom) return;
  const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  return (getComputedStyle(event.currentTarget).direction === 'rtl' ? 1 - x : x) * duration;
}

/** A committed seek may load an entire chapter or start a fresh transcode. */
export function useSeekRange(current: number, max: number, seek?: (position: number) => void) {
  const [preview, setPreview] = useState<number>();
  const pointer = useRef<number | undefined>(undefined);
  const value = Math.min(max || current, preview ?? current);
  function cancel(event: SeekPointer) {
    if (pointer.current !== event.pointerId) return;
    pointer.current = undefined;
    setPreview(undefined);
  }
  const range = {
    min: 0, max, value,
    onChange(event: ChangeEvent<HTMLInputElement>) {
      if (pointer.current === undefined) seek?.(event.currentTarget.valueAsNumber);
    },
    onPointerDown(event: SeekPointer) {
      if (!event.isPrimary || event.button !== 0 || pointer.current !== undefined) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      pointer.current = event.pointerId;
      setPreview(seekPosition(event, max));
    },
    onPointerMove(event: SeekPointer) {
      if (pointer.current === event.pointerId) setPreview(seekPosition(event, max));
    },
    onPointerUp(event: SeekPointer) {
      if (pointer.current !== event.pointerId) return;
      cancel(event);
      const target = seekPosition(event, max);
      if (target !== undefined) seek?.(target);
    },
    onLostPointerCapture: cancel, onPointerCancel: cancel,
  };
  return { range, position: value, dragging: preview !== undefined };
}
