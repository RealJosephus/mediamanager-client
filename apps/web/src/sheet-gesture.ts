// Native scrolling keeps the gesture unless the first movement is a downward
// pull at the top. Do not steal a scroll that reaches the top midway through.
function atTop(target: Element, sheet: HTMLDialogElement) {
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollTop > 1) return false;
    if (node === sheet) return true;
  }
  return false;
}

const interactive = 'input, textarea, select, [contenteditable], [role=slider], [draggable=true], [data-reorder-handle], .stage, .native-stage, .timeline-scrubber';

export function bindSheetGesture(sheet: HTMLDialogElement, dismiss: () => void | Promise<void>) {
  const win = sheet.ownerDocument.defaultView!;
  const narrow = win.matchMedia('(max-width: 639px)');
  let pull: { x: number; y: number; distance: number; id: number; mouse: boolean } | undefined;
  let animation = 0, blockClick = false, travel = 0;
  let video: HTMLElement | null = null;
  const reduced = () => sheet.ownerDocument.documentElement.hasAttribute('data-reduced-motion') ||
    win.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function move(pixels: number) {
    sheet.style.translate = pixels ? '0 ' + pixels + 'px' : '';
    if (pixels) sheet.style.setProperty('--sheet-dim', String(Math.max(0, 1 - pixels / travel)));
    else sheet.style.removeProperty('--sheet-dim');
    video?.dispatchEvent(new Event('sheet-position'));
  }
  function finish(cancel: boolean) {
    const distance = pull?.distance;
    pull = undefined;
    if (!distance) return;
    const height = sheet.getBoundingClientRect().height;
    const close = !cancel && distance >= Math.min(180, Math.max(72, height * .25));
    const end = close ? travel : 0;
    const start = win.performance.now();
    const settle = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - start) / (close ? 150 : 190)));
      if (progress < 1 && !reduced() && sheet.open) {
        move(end + (distance - end) * (1 - progress) ** 3);
        animation = win.requestAnimationFrame(settle);
        return;
      }
      animation = 0;
      if (!close || !sheet.open) { move(0); return; }
      if (!reduced()) move(end);
      // Releasing a playing episode can take several frames. Keep the sheet
      // offscreen until unmount, or restore it if dismissal was declined.
      const restore = () => {
        if (!events.signal.aborted) move(0);
      };
      const pending = dismiss();
      if (pending) void pending.then(restore, restore);
      else restore();
    };
    settle(start);
  }
  function begin(target: EventTarget | null, x: number, y: number, id: number, mouse: boolean) {
    blockClick = false;
    if (animation || !(target instanceof Element) || target.closest('dialog') !== sheet ||
        target.closest(interactive) || sheet.matches('[role=alertdialog], .photo-lightbox, [data-address-editor], [data-player], [aria-busy=true]') ||
        sheet.querySelector('[data-episode-full], .stage[data-immersive], .native-library-playback, [data-player-drawer=open]') ||
        (win.visualViewport?.scale ?? 1) > 1) return;
    const handle = target.closest('[data-handle]');
    if (sheet.dataset.sheet !== 'true' && !(narrow.matches && sheet.matches('.media-sheet, .modal, .room-drawer'))) return;
    if (mouse && !handle || !handle && !atTop(target, sheet)) return;
    const bounds = sheet.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    travel = Math.max(1, win.innerHeight - bounds.top);
    video = sheet.querySelector('.stage[data-native-inline]');
    pull = { x, y, distance: 0, id, mouse };
  }
  function drag(event: Event, x: number, y: number) {
    if (!pull) return;
    const dy = y - pull.y, dx = Math.abs(x - pull.x);
    if (!blockClick) {
      if (dy < -5 || dx > 8 && dx >= dy * .8 || !event.cancelable) { finish(true); return; }
      if (dy < 7) return;
      blockClick = true;
    }
    if (event.cancelable) event.preventDefault();
    pull.distance = Math.max(0, dy - 6);
    if (!reduced()) move(pull.distance);
  }
  function touchStart(event: TouchEvent) {
    if (event.touches.length !== 1) { finish(true); return; }
    const point = event.touches[0]!;
    begin(event.target, point.clientX, point.clientY, point.identifier, false);
  }
  function touchMove(event: TouchEvent) {
    if (!pull || pull.mouse) return;
    const point = event.touches[0];
    if (event.touches.length !== 1 || point?.identifier !== pull.id) { finish(true); return; }
    drag(event, point.clientX, point.clientY);
  }
  function touchEnd(event: TouchEvent) {
    if (pull && !pull.mouse) finish(event.type === 'touchcancel' || !!event.touches.length);
  }
  function pointerDown(event: PointerEvent) {
    if (event.pointerType === 'touch' || !event.isPrimary || event.button) return;
    begin(event.target, event.clientX, event.clientY, event.pointerId, true);
  }
  function pointerMove(event: PointerEvent) {
    if (!pull?.mouse || event.pointerId !== pull.id) return;
    drag(event, event.clientX, event.clientY);
    if (blockClick && !sheet.hasPointerCapture(event.pointerId)) sheet.setPointerCapture(event.pointerId);
  }
  function pointerEnd(event: PointerEvent) {
    if (pull?.mouse && event.pointerId === pull.id) finish(event.type !== 'pointerup');
  }
  function click(event: MouseEvent) {
    if (!blockClick || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
    blockClick = false;
  }
  const events = new AbortController();
  const options = { signal: events.signal, capture: true };
  sheet.addEventListener('touchstart', touchStart, { ...options, passive: true });
  sheet.addEventListener('touchmove', touchMove, { ...options, passive: false });
  sheet.addEventListener('touchend', touchEnd, options);
  sheet.addEventListener('touchcancel', touchEnd, options);
  sheet.addEventListener('pointerdown', pointerDown, options);
  sheet.addEventListener('pointermove', pointerMove, options);
  sheet.addEventListener('pointerup', pointerEnd, options);
  sheet.addEventListener('pointercancel', pointerEnd, options);
  sheet.addEventListener('click', click, options);
  return () => {
    events.abort();
    win.cancelAnimationFrame(animation);
    if (sheet.style.translate) move(0);
  };
}
