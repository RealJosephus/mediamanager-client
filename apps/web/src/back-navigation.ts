import { backStack } from '@mediamanager/app-state/back-stack';

/** Web history is an index into the live UI. A pop never calls back a second time. */
function connectHistory() {
  const id = Math.random().toString(36).slice(2);
  const marker = (depth: number) => ({ ...history.state, mediaNavigation: { id, depth } });
  let depth = 0, rewinding = false, scheduled = false, live = true;
  const previous = history.state, restoration = history.scrollRestoration;
  history.scrollRestoration = 'manual';
  history.replaceState(marker(0), '');

  function sync() {
    scheduled = false;
    if (!live || rewinding) return;
    const target = backStack.depth;
    if (depth > target) {
      // A button or keyboard action already changed the UI. Move the browser cursor only.
      rewinding = true;
      history.go(target - depth);
      return;
    }
    while (depth < target) history.pushState(marker(++depth), '');
  }
  function schedule() {
    if (!scheduled) { scheduled = true; queueMicrotask(sync); }
  }
  function pop(event: PopStateEvent) {
    const next = event.state?.mediaNavigation;
    if (next?.id !== id) { rewinding = false; return; }
    const before = depth;
    depth = next.depth;
    if (rewinding) { rewinding = false; schedule(); return; }
    if (depth < before && backStack.consume('history')) {
      // A guard may keep the page open or present an additional confirmation.
      requestAnimationFrame(() => { if (live && depth < backStack.depth) schedule(); });
    } else if (depth > before) {
      // Forward must not resurrect discarded forms, credentials or expired playback sessions.
      depth = backStack.depth;
      history.replaceState(marker(depth), '');
    }
  }
  const unsubscribe = backStack.subscribe(schedule);
  window.addEventListener('popstate', pop);
  schedule();
  return () => {
    live = false;
    unsubscribe();
    window.removeEventListener('popstate', pop);
    history.scrollRestoration = restoration;
    if (history.state?.mediaNavigation?.id === id) history.replaceState(previous, '');
  };
}

export function connectBackNavigation(native: boolean) {
  const disconnect = !native && connectHistory();
  let composing = false;
  const started = () => { composing = true; };
  const ended = () => { composing = false; };
  const system = () => { if (!composing) backStack.consume('system'); };
  function keyboard(event: KeyboardEvent) {
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowLeft' &&
        !event.defaultPrevented && !composing && !event.isComposing && event.keyCode !== 229 &&
        !document.querySelector('dialog[open]') && backStack.top?.layer !== 'workspace' &&
        !(event.target instanceof Element && event.target.closest('input, textarea, [contenteditable=true]'))) {
      if (event.repeat ? backStack.top : backStack.consume('keyboard')) event.preventDefault();
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || composing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.repeat) { if (backStack.top) event.preventDefault(); return; }
    if (backStack.consume('keyboard')) event.preventDefault();
  }
  let handled = false;
  function pointer(event: MouseEvent) {
    if (event.button !== 3 || composing || event.defaultPrevented) return;
    if (event.type === 'mousedown') handled = backStack.consume('pointer');
    if (handled) event.preventDefault();
  }
  window.addEventListener('keydown', keyboard);
  window.addEventListener('mousedown', pointer);
  window.addEventListener('mouseup', pointer);
  window.addEventListener('auxclick', pointer);
  window.addEventListener('compositionstart', started);
  window.addEventListener('compositionend', ended);
  window.addEventListener('host-back', system);
  return () => {
    window.removeEventListener('keydown', keyboard);
    window.removeEventListener('mousedown', pointer);
    window.removeEventListener('mouseup', pointer);
    window.removeEventListener('auxclick', pointer);
    window.removeEventListener('compositionstart', started);
    window.removeEventListener('compositionend', ended);
    window.removeEventListener('host-back', system);
    if (disconnect) disconnect();
  };
}
