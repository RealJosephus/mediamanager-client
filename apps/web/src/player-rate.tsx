import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { rateLabel, rateSteps } from '@mediamanager/host-core/player-osd';
import { OsdIcon } from './osd-icon';
import { isStationaryPointer } from './transport-gestures';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';

// Keep the picker on the picture. Scroll by whole rows so neither end of
// the list starts with a clipped option. A very short picture uses a sheet.
function place(panel: HTMLDialogElement, anchor: HTMLElement, list: HTMLElement) {
  const stage = anchor.closest<HTMLElement>('.stage,.native-stage')!;
  const bounds = stage.getBoundingClientRect(), box = anchor.getBoundingClientRect();
  const view = visualViewport;
  const left = Math.max(bounds.left, view?.offsetLeft ?? 0) + 14;
  const right = Math.min(bounds.right, (view?.offsetLeft ?? 0) + (view?.width ?? innerWidth)) - 14;
  const top = Math.max(bounds.top, view?.offsetTop ?? 0) + 8;
  const bottom = Math.min(bounds.bottom, (view?.offsetTop ?? 0) + (view?.height ?? innerHeight)) - 8;
  const sheet = !box.width || box.top - top < 160;
  panel.toggleAttribute('data-sheet', sheet);
  const height = sheet ? bottom - top : box.top - top - 8;
  const width = Math.max(0, Math.min(sheet ? 324 : 172, right - left));
  const overhead = sheet ? 56 : 16;
  const rows = Math.max(1, Math.min(list.childElementCount, Math.floor((height - overhead) / 44)));
  const size = Math.min(height, rows * 44 + overhead);
  const center = sheet ? (left + right) / 2 : (box.left + box.right) / 2;
  panel.style.width = width + 'px';
  panel.style.height = size + 'px';
  panel.style.left = Math.max(left, Math.min(right - width, center - width / 2)) + 'px';
  panel.style.top = (sheet ? (bottom + top - size) / 2 : box.top - 8 - size) + 'px';
  const active = list.querySelector<HTMLElement>('[tabindex="0"]');
  if (active) list.scrollTop = active.offsetTop - Math.floor((rows - 1) / 2) * 44;
}

export type RateMenuChange = (dismiss: (() => void) | undefined, selected?: boolean) => void;

export function PlayerRate({ controller, label, back, onMenu }: {
  controller: LevelController; label: string; back: string; onMenu?: RateMenuChange;
}) {
  const { rate } = usePlaybackLevels(controller);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number>();
  const values = rateSteps(controller.maximum).reverse();
  const open = active !== undefined && rate !== undefined;
  function show() {
    if (rate === undefined) return;
    const index = values.indexOf(rate);
    setActive(index >= 0 ? index : 0);
  }
  function dismiss(selected = false) {
    dialog.current?.close();
    setActive(undefined);
    onMenu?.(undefined, selected);
    if (trigger.current?.offsetWidth) trigger.current.focus({ preventScroll: true });
  }
  useBackAction('selection', open && !onMenu ? () => dismiss() : undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const panel = dialog.current!, button = trigger.current!, rows = list.current!;
    const position = () => place(panel, button, rows);
    const scroll = (event: Event) => { if (!event.composedPath().includes(panel)) position(); };
    panel.showModal();
    position();
    onMenu?.(() => dismiss());
    const observer = new ResizeObserver(position);
    observer.observe(button);
    observer.observe(button.closest('.stage,.native-stage')!);
    window.addEventListener('scroll', scroll, true);
    visualViewport?.addEventListener('resize', position);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', scroll, true);
      visualViewport?.removeEventListener('resize', position);
      panel.close();
    };
  }, [open, onMenu]);
  useLayoutEffect(() => {
    if (!open) return;
    const rows = list.current!;
    const item = rows.querySelector<HTMLButtonElement>('[tabindex="0"]')!;
    item.focus({ preventScroll: true });
    if (item.offsetTop < rows.scrollTop) rows.scrollTop = item.offsetTop;
    if (item.offsetTop + item.offsetHeight > rows.scrollTop + rows.clientHeight) {
      rows.scrollTop = item.offsetTop + item.offsetHeight - rows.clientHeight;
    }
  }, [active, open]);

  function move(event: KeyboardEvent) {
    if (active === undefined || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const n = values.length;
    if (event.key === 'Home') setActive(0);
    else if (event.key === 'End') setActive(n - 1);
    else if (event.key === 'ArrowUp') setActive((active + n - 1) % n);
    else if (event.key === 'ArrowDown') setActive((active + 1) % n);
    else if (event.key === 'Escape') dismiss();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  if (rate === undefined || !values.length) return null;
  return <>
    <button ref={trigger} className="choice-trigger" type="button" aria-haspopup="listbox" aria-expanded={open}
      aria-label={label + ' ' + rateLabel(rate)} aria-controls={open ? id : undefined} onClick={show}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(); }
      }}>{rateLabel(rate)}</button>
    {open && <dialog ref={dialog} className="player-rate" aria-label={label} aria-modal="true" onKeyDown={move}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dismiss();
      }}>
      <div className="rate-heading"><button type="button" aria-label={back} onClick={() => dismiss()}>
        <OsdIcon name="back" />
      </button>{label}</div>
      <div id={id} role="listbox" aria-label={label} ref={list}>
        {values.map((value, index) => <button key={value} type="button" role="option" aria-selected={value === rate}
          tabIndex={active === index ? 0 : -1} onClick={() => { void controller.update({ rate: value }); dismiss(true); }}
          onPointerMove={event => {
            if (!event.buttons && event.pointerType === 'mouse' && !isStationaryPointer(event.nativeEvent)) setActive(index);
          }}>
          {rateLabel(value)}
          {value === rate && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 12 5 5L20 6" fill="none" stroke="currentColor" strokeWidth="2" /></svg>}
        </button>)}
      </div>
    </dialog>}
  </>;
}
