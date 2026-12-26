import { backStack } from '@mediamanager/app-state/back-stack';
import { trackPointerActivity } from './transport-gestures';
import { directionalTarget, gamepadReader, type Direction, type PadAction } from '@mediamanager/app-state/gamepad';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

const controls = 'button, a[href], input:not([type=hidden]), summary, textarea, [tabindex], [contenteditable=true]';
const modal = 'dialog[open], [aria-modal=true]:not(dialog)';
const lists = '[role=listbox], [role=menu]';
const grid = '.catalog-grid, .home-strip, .library-tiles, .credit-grid, .detail-credits, .season-cards, .media-file-list, [role=grid], [data-choice-grid]';

function visible(node: HTMLElement) {
  return !node.closest('[inert], [hidden], [aria-hidden=true], dialog:not([open])') &&
    !!node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
}

function enabled(node: HTMLElement) {
  return !node.matches(':disabled, [aria-disabled=true]') &&
    (node.tabIndex >= 0 || node.matches('[role=option], [role=menuitem], .rail-track[role=toolbar] > button')) && visible(node);
}

function scope() {
  const active = document.activeElement?.closest<HTMLElement>(modal);
  if (active && visible(active)) return active;
  const top = [...document.querySelectorAll<HTMLElement>(modal)].findLast(visible);
  if (top) return top;
  const drawer = [...document.querySelectorAll<HTMLElement>('[data-player-drawer=open]')].findLast(visible);
  const expanded = [...document.querySelectorAll<HTMLElement>('[aria-expanded=true][aria-controls]')];
  const inline = new Set(expanded.map(trigger => document.getElementById(trigger.getAttribute('aria-controls')!))
    .filter((node): node is HTMLElement => !!node && node.matches(lists) && visible(node)));
  const portal = [...document.querySelectorAll<HTMLElement>(lists)].findLast(node =>
    !inline.has(node) && visible(node) && (!drawer || drawer.contains(node)));
  return portal ?? [...inline].findLast(node => !drawer || drawer.contains(node)) ?? drawer ??
    document.getElementById('root') ?? document.body;
}

export function focusAndReveal(node: HTMLElement) {
  node.focus({ preventScroll: true });
  revealFocused(node);
}

export function revealFocused(node: HTMLElement) {
  if (document.activeElement === node) {
    const card = node.matches('.card-actions') && node.closest<HTMLElement>('.catalog-grid .media-card');
    const row = node.closest<HTMLElement>('.media-file-row, .catalog-notice, [data-queue] .media-card');
    (card || (row && row.offsetHeight <= innerHeight / 2 ? row : node)).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function measure(node: HTMLElement) {
  const rect = node.getBoundingClientRect();
  // Align adjacent actions to the same row even when a wrapped title is taller than its thumbnail.
  const split = node.closest('.media-file-row, [data-queue] .media-card');
  if (split) {
    const row = split.getBoundingClientRect();
    const icon = node.querySelector('.play-disc, .local-file-thumb')?.getBoundingClientRect() ?? rect;
    return { node, left: icon.left, width: icon.width, top: row.top, height: row.height };
  }
  // Measure the whole card, including its action area.
  const box = node.matches('.card-link') ? node.closest('.media-card')?.getBoundingClientRect() ?? rect : rect;
  return { node, left: box.left, top: box.top, width: box.width, height: box.height };
}

function move(root: HTMLElement, from: HTMLElement, direction: Direction, selector = controls) {
  const origin = measure(from), parent = from.closest(grid);
  const acrossRows = (direction === 'up' || direction === 'down') && from.matches('.card-link') && from.closest('.home-row');
  const items = [...root.querySelectorAll<HTMLElement>(selector)]
    .filter(node => node !== from && !node.matches('.card-actions') && enabled(node)).map(measure);
  // The fixed bottom bar can be closer than the next shelf on narrow screens.
  const next = directionalTarget(origin, items, direction, parent ? item =>
    item.node.closest(grid) === parent || !!acrossRows && item.node.matches('.home-row .card-link') : undefined);
  if (next) focusAndReveal(next.node);
}

const arrows: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const gridEntries = '.card-link, .queue-play, .detail-term, .term-toggle, .season-card, .media-file-row > button, [data-choice-grid] button';

export function moveInGrid(event: ReactKeyboardEvent<HTMLElement>) {
  const root = event.currentTarget, from = event.target;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !(from instanceof HTMLElement) || !from.matches(gridEntries) || from.closest(grid) !== root) return;
  const direction = arrows[event.key];
  if (direction) {
    event.preventDefault();
    move(root, from, direction, gridEntries);
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    const items = [...root.querySelectorAll<HTMLElement>(root.matches('.media-file-list') ? '[data-item-key]' : gridEntries)];
    const next = event.key === 'Home' ? items.find(enabled) : items.findLast(enabled);
    if (next) focusAndReveal(next);
  }
}

function adjust(input: HTMLInputElement, direction: 'left' | 'right') {
  const forward = (direction === 'right') !== (getComputedStyle(input).direction === 'rtl');
  const previous = input.value;
  if (input.step === 'any') {
    const step = (Number(input.max || 100) - Number(input.min || 0)) / 100;
    input.valueAsNumber += forward ? step : -step;
  } else if (forward) input.stepUp();
  else input.stepDown();
  if (previous !== input.value) {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function transportEntry(stage: Element) {
  return stage.querySelector<HTMLElement>('.transport-play') ??
    stage.querySelector<HTMLElement>('.transport-row button:enabled');
}

function handle(action: PadAction) {
  const root = scope(), focused = document.activeElement;
  const current = focused instanceof HTMLElement && root.contains(focused) && enabled(focused) ? focused : undefined;
  const target = current ?? root;
  // A dedicated modal or control can own an action without synthesizing system key presses.
  if (!target.dispatchEvent(new CustomEvent<PadAction>('gamepad-action', { detail: action, bubbles: true, cancelable: true }))) return;
  if (action === 'back') {
    backStack.consume('remote');
    return;
  }
  const bar = current?.closest('.controls');
  if (bar && current?.closest('.transport-row') && action === 'up') {
    const seek = bar.querySelector<HTMLElement>('.timeline-scrubber input');
    if (seek && enabled(seek)) { focusAndReveal(seek); return; }
  }
  if (bar && current?.matches('.timeline-scrubber input') && (action === 'down' || action === 'up')) {
    const next = action === 'down' ? transportEntry(bar)
      : bar.closest('.stage, .native-stage')?.querySelector<HTMLElement>('[data-panel=settings]');
    if (next && enabled(next)) { focusAndReveal(next); return; }
  }
  const stage = [...root.querySelectorAll<HTMLElement>('.stage, .native-stage')].find(node =>
    visible(node) && transportEntry(node) && !node.hasAttribute('data-controls-locked'));
  if (stage?.matches('.inactive')) {
    stage.dispatchEvent(new Event('gamepad-wake'));
    requestAnimationFrame(() => {
      const entry = transportEntry(stage);
      if (entry && enabled(entry) && scope().contains(entry)) focusAndReveal(entry);
    });
    return;
  }
  stage?.dispatchEvent(new Event('gamepad-wake'));
  if (!current) {
    const entry = (stage && transportEntry(stage)) ??
      [...root.querySelectorAll<HTMLElement>(controls)].find(enabled);
    if (entry) focusAndReveal(entry);
    return;
  }
  if (action === 'accept' || action === 'menu') {
    const button = action === 'accept' ? current : current.closest('.media-card')?.querySelector<HTMLElement>('.card-actions');
    if (button && enabled(button)) {
      button.click();
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && enabled(current) && scope().contains(current)) focusAndReveal(current);
      });
    }
  } else if (current instanceof HTMLInputElement && current.type === 'range' && (action === 'left' || action === 'right')) {
    adjust(current, action);
  } else move(root, current, action);
}

export function connectGamepadNavigation() {
  const readers = new Map<number, ReturnType<typeof gamepadReader>>();
  let frame = 0, waitForRelease = false;
  const releasePointer = trackPointerActivity(window, pointer);
  function reset() {
    cancelAnimationFrame(frame);
    frame = 0;
    readers.clear();
    waitForRelease = true;
    pointer();
  }
  function pointer() {
    if (document.documentElement.hasAttribute('data-gamepad')) document.documentElement.removeAttribute('data-gamepad');
  }
  function poll(now: number) {
    frame = 0;
    if (document.hidden || !document.hasFocus()) return;
    let devices: (Gamepad | null)[];
    try { devices = navigator.getGamepads(); } catch { return; }
    const connected = new Set<number>();
    let action: PadAction | undefined;
    for (const device of devices) {
      if (!device?.connected || device.mapping !== 'standard') continue;
      connected.add(device.index);
      const read = readers.get(device.index) ?? gamepadReader(waitForRelease);
      readers.set(device.index, read);
      const next = read(device, now);
      action ??= next;
    }
    waitForRelease = false;
    for (const index of readers.keys()) if (!connected.has(index)) readers.delete(index);
    if (!readers.size) { pointer(); return; }
    frame = requestAnimationFrame(poll);
    if (action) {
      document.documentElement.setAttribute('data-gamepad', '');
      handle(action);
    }
  }
  function start() {
    if (!frame && !document.hidden && typeof navigator.getGamepads === 'function') frame = requestAnimationFrame(poll);
  }
  function visibility() { if (document.hidden) reset(); else start(); }
  window.addEventListener('gamepadconnected', start);
  window.addEventListener('focus', start);
  window.addEventListener('blur', reset);
  window.addEventListener('keydown', pointer, true);
  document.addEventListener('visibilitychange', visibility);
  start();
  return () => {
    reset();
    window.removeEventListener('gamepadconnected', start);
    window.removeEventListener('focus', start);
    window.removeEventListener('blur', reset);
    releasePointer();
    window.removeEventListener('keydown', pointer, true);
    document.removeEventListener('visibilitychange', visibility);
  };
}
