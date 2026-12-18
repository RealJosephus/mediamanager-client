import { useWindowAppearance } from './window-appearance';
import type { PadAction } from '@mediamanager/app-state/gamepad';
import { fitPhoto, resizePhoto, transformPhoto, usePhotoViewer, type PhotoFeed, type PhotoTransform, type Point } from '@mediamanager/app-state/photos';
import { formatDateShort, formatMeasurement, formatWallClockTime, inlineStep } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type Ref } from 'react';
import { IconButton } from './library-heading';
import { focusAndReveal } from './gamepad-navigation';
import { AnchoredPopover } from './selection-controls';
import { EmptyState, LoadButton, RetryNotice } from './empty-state';
import { formatBytes } from './download-size';
import { ImagePending, MediaImage } from './media-image';
import { useModal } from './modal';
import { observePanelSize } from './anchored-panel';
import './photo-lightbox.css';

const zoomStep = 2;

export function PhotoLoadError({ more, retry, pending, ref }: {
  more: boolean; retry(): void; pending?: boolean; ref?: Ref<HTMLButtonElement>;
}) {
  const t = useMessages();
  return <RetryNotice className="photo-retry" ref={ref} pending={pending} emptyIcon={more ? undefined : 'photo'}
    message={t(more ? 'player:photoMoreFailed' : 'player:photoLoadFailed')} retry={retry} />;
}

type Gesture = {
  focus: Point; distance: number; transform: PhotoTransform; multiple: boolean; moved: boolean; interrupted: boolean; doubleTap?: boolean;
};
function measure(points: Map<number, Point>) {
  const [a, b] = [...points.values()];
  if (!a) return;
  return b ? { focus: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) }
    : { focus: a, distance: 0 };
}

export function restoreThumbnail(root: Element | null, key: string, index: number) {
  if (!root) return;
  requestAnimationFrame(() => {
    if (!root.isConnected) return;
    // Closing a native dialog can restore its opener before this frame. Move
    // from that thumbnail to the last slide, but respect a new focus elsewhere.
    const doc = root.ownerDocument, focused = doc.activeElement;
    if (focused && focused !== doc.body && focused !== root.closest('dialog')
        && !(root.contains(focused) && focused.matches('button[data-slide]'))) return;
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[data-slide]:not(:disabled)')];
    const target = buttons.find(button => button.dataset.slide === key) ?? buttons[Math.min(index, buttons.length - 1)];
    if (target) focusAndReveal(target);
  });
}

export function PhotoLightbox({ feed, first, close }: {
  feed: PhotoFeed; first: string; close(key: string, index: number): void;
}) {
  const t = useMessages(), viewer = usePhotoViewer(feed, first);
  const { slide, photo, broken, chrome, details, facts, index, playing } = viewer;
  const { formatLocale, hourCycle } = useDeviceFormats();
  const file = slide?.file;
  const hasInfo = !!file || facts.length > 0;
  const infoButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null), scene = useRef<HTMLDivElement>(null), image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>()), start = useRef<Gesture>(undefined);
  const tap = useRef<{ timer: number; point: Point }>(undefined);
  const [transform, render] = useState(fitPhoto), current = useRef(fitPhoto);
  const zoomed = transform.scale > 1;
  useModal(dialog);
  useWindowAppearance('photo', true);
  function exit() { close(slide?.key ?? first, Math.max(0, index)); }
  function playback() {
    update(fitPhoto);
    viewer.togglePlayback();
  }
  function back() {
    if (details) viewer.toggleDetails();
    else if (zoomed) update(fitPhoto);
    else exit();
  }
  function update(value: PhotoTransform) {
    current.current = value;
    render(value);
  }
  function cancelTap() {
    if (tap.current) window.clearTimeout(tap.current.timer);
    tap.current = undefined;
  }
  function clearGesture() {
    cancelTap();
    pointers.current.clear();
    start.current = undefined;
  }
  function adjust(initial: PhotoTransform, from: Point, to: Point, factor: number) {
    const img = image.current, stage = scene.current;
    if (!img || !stage || !img.naturalHeight) return;
    update(transformPhoto(stage.getBoundingClientRect(), img.naturalWidth / img.naturalHeight, initial, from, to, factor));
  }
  function zoom(factor: number, anchor?: Point) {
    const stage = scene.current;
    if (!stage) return;
    const point = anchor ?? { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
    viewer.pause();
    adjust(current.current, point, point, factor);
  }
  useLayoutEffect(() => {
    update(fitPhoto);
    if (!slide && !feed.loading) exit();
    return clearGesture;
  }, [slide?.key, feed.loading && !slide]);
  useLayoutEffect(() => {
    if (!chrome || !dialog.current?.contains(document.activeElement)) scene.current?.focus({ preventScroll: true });
  }, [chrome, slide?.key, broken, viewer.failed]);
  function navigate(key: string) {
    if (key === 'Home' || key === 'End') { viewer.jumpToEdge(key === 'End'); return true; }
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
    if (zoomed && (horizontal || key === 'ArrowUp' || key === 'ArrowDown')) {
      const d = key === 'ArrowLeft' || key === 'ArrowUp' ? 100 : -100;
      adjust(transform, { x: 0, y: 0 }, { x: horizontal ? d : 0, y: horizontal ? 0 : d }, 1);
    } else if (horizontal) viewer.step(inlineStep(key === 'ArrowRight', getComputedStyle(scene.current!).direction));
    else return false;
    return true;
  }
  useLayoutEffect(() => {
    const node = scene.current!;
    function gamepad(event: Event) {
      const { detail: action } = event as CustomEvent<PadAction>;
      cancelTap();
      if (action === 'back') return;
      if (action === 'accept') viewer.toggleChrome();
      else if (action === 'menu' && hasInfo) viewer.toggleDetails();
      else if (!navigate('Arrow' + action[0]!.toUpperCase() + action.slice(1))) {
        if (chrome) return;
        viewer.toggleChrome();
      }
      event.preventDefault();
    }
    node.addEventListener('gamepad-action', gamepad);
    return () => node.removeEventListener('gamepad-action', gamepad);
  });
  useEffect(() => {
    const node = scene.current!;
    let bounds = node.getBoundingClientRect();
    const stop = observePanelSize(() => {
      const next = node.getBoundingClientRect(), img = image.current;
      if (!next.width || !next.height || next.width === bounds.width && next.height === bounds.height) return;
      clearGesture();
      if (img?.naturalHeight) update(resizePhoto(bounds, next, img.naturalWidth / img.naturalHeight, current.current));
      bounds = next;
    }, node);
    const hide = () => { if (document.hidden) { clearGesture(); viewer.pause(); } };
    document.addEventListener('visibilitychange', hide);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', hide);
    };
  }, []);
  function point(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.x, y: event.clientY - rect.y };
  }
  function resetGesture(multiple: boolean) {
    const origin = measure(pointers.current);
    start.current = origin ? { ...origin, transform: current.current, multiple, moved: false, interrupted: playing } : undefined;
  }
  function down(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    const last = tap.current, at = point(event);
    cancelTap();
    viewer.pause(); event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, at);
    resetGesture(pointers.current.size === 2);
    if (last && start.current && Math.hypot(at.x - last.point.x, at.y - last.point.y) < 24) start.current.doubleTap = true;
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId) || !start.current) return;
    pointers.current.set(event.pointerId, point(event));
    const { focus, distance } = measure(pointers.current)!, origin = start.current;
    if (Math.hypot(focus.x - origin.focus.x, focus.y - origin.focus.y) >= 8) origin.moved = true;
    if (origin.distance || origin.moved && origin.transform.scale > 1) {
      adjust(origin.transform, origin.focus, focus, origin.distance ? distance / origin.distance : 1);
    }
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    const origin = start.current;
    if (!pointers.current.delete(event.pointerId)) return;
    resetGesture(true);
    if (!origin || origin.multiple || event.type !== 'pointerup') return;
    const end = point(event), dx = end.x - origin.focus.x, dy = end.y - origin.focus.y;
    if (!origin.moved && Math.hypot(dx, dy) < 8) {
      if (details) { viewer.toggleDetails(); return; }
      if (origin.doubleTap) {
        if (zoomed) update(fitPhoto);
        else zoom(zoomStep, end);
      } else if (!origin.interrupted) {
        // A double tap zooms without dismissing and remounting the controls between taps.
        tap.current = { point: end, timer: window.setTimeout(() => {
          tap.current = undefined;
          viewer.toggleChrome();
        }, 260) };
      }
    } else if (origin.transform.scale === 1 && Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      viewer.step(inlineStep(dx < 0, getComputedStyle(event.currentTarget).direction));
    }
  }
  return <dialog ref={dialog} className="photo-lightbox" data-theme="dark" aria-label={slide?.title ?? t('player:photos')} role="dialog" aria-modal="true"
    data-broken={broken || undefined}
    onPointerDownCapture={event => {
      if (!scene.current?.contains(event.target as Node)) cancelTap();
      event.currentTarget.dataset.input = 'pointer';
    }}
    onKeyDownCapture={event => { cancelTap(); event.currentTarget.dataset.input = event.key === 'Tab' ? 'tab' : 'keyboard'; }}
    onToggle={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); event.stopPropagation(); back(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (details || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
      const key = event.key;
      if (key === 'Escape') back();
      else if (key === 'Tab' && !chrome) viewer.toggleChrome();
      else if (key === ' ' && event.target === scene.current && (playing || viewer.next)) playback();
      else if ((key === 'Enter' || key === ' ') && event.target === scene.current) viewer.toggleChrome();
      else {
        if (key === '+' || key === '=') zoom(zoomStep);
        else if (key === '-') zoom(1 / zoomStep);
        else if (key === '0') { viewer.pause(); update(fitPhoto); }
        else if (!navigate(key)) return;
      }
      event.preventDefault();
    }}>
    <div ref={scene} tabIndex={0} className="photo-scene" role="group" aria-label={t('player:photoControls')} data-zoomed={zoomed}
      onPointerDown={down} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      {!broken && photo &&
        <MediaImage variant="lightbox" imgRef={image} key={slide?.key} src={photo.imageUrl} alt={photo.title}
          style={{ transform: 'translate(' + transform.x + 'px, ' + transform.y + 'px) scale(' + transform.scale + ')' }}
          onError={() => viewer.mark(true)} onLoad={({ currentTarget }) => viewer.mark(false, currentTarget.naturalWidth, currentTarget.naturalHeight)} />}
      {(viewer.pending || viewer.waiting) && <ImagePending label={t('library:loading')} />}
    </div>
    {broken && <EmptyState role="alert" icon="photo" title={t('player:photoUnavailable')} hint={chrome ? undefined : slide?.title}>
      {chrome && viewer.reload && <LoadButton compactIcon="reload" label={t('player:photoReload')} load={viewer.reload} />}
    </EmptyState>}
    {chrome && <>
      <header>
        <IconButton icon="back" label={t('player:backToPhotos')} onClick={exit} />
        <div className="library-page-title" aria-live="polite">
          <strong dir="auto" title={slide?.title}>{slide?.title}</strong>
          {slide?.directory && <bdi title={slide.directory}>{slide.directory}</bdi>}
        </div>
        {viewer.sequence && <span dir="ltr">{formatMeasurement(index + 1, formatLocale)} / {formatMeasurement(feed.slides.length, formatLocale)}{feed.more || feed.loading || feed.retry ? '+' : ''}</span>}
        {hasInfo && <IconButton icon="info" ref={infoButton} label={t('player:photoDetails')} aria-haspopup="dialog"
          aria-expanded={details} onClick={viewer.toggleDetails} />}
      </header>
      <footer>
        {viewer.failed && <PhotoLoadError more pending={feed.loading} retry={viewer.retry} />}
        <div className="photo-tools">
          {viewer.sequence && <div>
            <IconButton icon="chevron-left" label={t('player:previousPhoto')} disabled={!viewer.previous} onClick={() => viewer.step(-1)} />
            <IconButton icon={playing ? 'pause' : 'play'} label={t(playing ? 'player:photoStop' : 'player:photoSlideshow')}
              disabled={!playing && !viewer.next} onClick={playback} />
            <IconButton icon="chevron-right" label={t('player:nextPhoto')} disabled={!viewer.next} onClick={() => viewer.step(1)} />
          </div>}
          {!broken && photo && <div>
            <IconButton icon="minus" label={t('player:photoZoomOut')} disabled={!zoomed} onClick={() => zoom(1 / zoomStep)} />
            <button type="button" className="photo-scale" aria-label={t('player:photoFit')} title={t('player:photoFit')} disabled={!zoomed} onClick={() => update(fitPhoto)}>
              {formatMeasurement(transform.scale, formatLocale, 0, 'percent')}
            </button>
            <IconButton icon="plus" label={t('player:photoZoomIn')} disabled={transform.scale >= 8} onClick={() => zoom(zoomStep)} />
          </div>}
        </div>
      </footer>
      {details && hasInfo && <AnchoredPopover title={t('player:photoDetails')} trigger={infoButton} align="end" width={340}
        className="photo-info" onClose={viewer.toggleDetails}
        headerAction={<IconButton icon="close" label={t('common:close')} onClick={viewer.toggleDetails} />}>
        <aside>
          <bdi>{slide?.title}</bdi>
          <dl>
            {facts.map(([label, value]) => <div key={label}><dt>{t(label)}</dt>
              <dd><bdi dir={label === 'player:photoDimensions' ? 'ltr' : 'auto'}>{value}</bdi></dd></div>)}
            {file && <div><dt>{t('player:photoFileSize')}</dt><dd dir="auto">{formatBytes(file.size, formatLocale)}</dd></div>}
            {slide?.directory && <div><dt>{t('fields:directory')}</dt><dd><bdi>{slide.directory}</bdi></dd></div>}
            {file && file.lastModified > 0 && <div><dt>{t('player:photoModified')}</dt><dd dir="auto">
              {formatDateShort(file.lastModified, formatLocale)} · {formatWallClockTime(file.lastModified, formatLocale, hourCycle)}
            </dd></div>}
          </dl>
        </aside>
      </AnchoredPopover>}
    </>}
  </dialog>;
}
