import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { useMessages } from '@mediamanager/i18n/react';
import { watchMatroskaPreviews } from '@mediamanager/libmedia-custom/matroska-preview';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import type { FilePlayback } from './file-player';
import { CorePlayer, type TransportProps } from './core-player';
import { NetworkImage } from './network-image';
import { observeVideoCues } from './video-cues';
import { isStationaryPointer } from './transport-gestures';
import { brightnessControl } from './window-appearance';
import 'virtual:player-feedback.css';
export { Icon } from './icon';
export type { TransportState, TransportProps } from './core-player';

export function PlaybackPending({ cancel, backdrop, closing }: { cancel?: () => void; backdrop?: Ref<HTMLDivElement>; closing?: boolean }) {
  const t = useMessages();
  return <>
    {backdrop && <div ref={backdrop} className="playback-backdrop" aria-hidden="true" />}
    <div className="playback-opening">
      <span role="status">{t(closing ? 'library:loading' : 'player:opening')}</span>
      {cancel && <button type="button" onClick={cancel}>{t('common:cancel')}</button>}
    </div>
  </>;
}

export function useIdleControls(playingTitle: string | null | undefined) {
  const stage = useRef<HTMLElement>(null);
  const [holding, setHolding] = useState(false);
  const { inactive, wake } = useIdleOverlay(holding ? null : playingTitle);
  const [hidden, setHidden] = useState(false);
  const show = useCallback(() => { setHidden(false); wake(); }, [wake]);
  const clearControlFocus = useCallback(() => {
    const current = document.activeElement;
    if (current instanceof HTMLElement && stage.current?.contains(current) &&
      current.closest('.player-strip, .controls') && !current.closest('dialog[open]')) current.blur();
  }, []);
  const hide = useCallback(() => {
    clearControlFocus();
    setHidden(true);
  }, [clearControlFocus]);
  // Two receiver commands can arrive in the same React batch. Reflect the
  // requested state immediately while preserving the normal idle deadline.
  const concealed = useRef(false);
  useLayoutEffect(() => { concealed.current = hidden || inactive; }, [hidden, inactive]);
  const toggle = useCallback(() => {
    const node = stage.current;
    if (!node || node.hidden || node.querySelector('[data-player-drawer="open"], dialog[open], [data-dragging=true], :scope > [role=alert]')) return;
    if (concealed.current) show();
    else hide();
    concealed.current = !concealed.current;
  }, [show, hide]);
  useLayoutEffect(() => { if (inactive) clearControlFocus(); }, [inactive, clearControlFocus]);
  useLayoutEffect(() => { setHidden(false); }, [playingTitle]);
  useEffect(() => {
    const node = stage.current;
    if (!node || !playingTitle && !hidden) return;
    node.style.setProperty('--overlay-fade', overlayFadeMs + 'ms');
    // Keep the tap's original hit target until the browser has dispatched its click.
    // :focus-visible also matches a restored menu trigger and a previously clicked
    // slider after a shortcut. Only an actual Tab journey should pin keyboard focus.
    let tabbing = false, pressed: number | undefined;
    const update = () => setHolding(pressed !== undefined ||
      !!node.querySelector('[data-player-drawer="open"], dialog[open], [data-dragging=true], .osd-title [data-repeat], :scope > [role=alert]') ||
      tabbing && !!node.querySelector('.controls :focus, .player-strip :focus, .skip-media-segment :focus'));
    const key = (event: KeyboardEvent) => {
      if (tabbing || event.key === 'Tab') {
        tabbing = event.key === 'Tab';
        update();
      }
    };
    const pointer = (event: PointerEvent) => {
      if (isStationaryPointer(event)) return;
      if (tabbing) { tabbing = false; update(); }
      if (event.type === 'pointerdown' && event.target instanceof Element && event.target.closest('.controls,.player-strip')) {
        pressed = event.pointerId;
        update();
      }
      if (event.pointerType !== 'touch') show();
    };
    const release = (event: Event) => {
      if (pressed === undefined || event instanceof PointerEvent && event.pointerId !== pressed) return;
      pressed = undefined;
      update();
      show();
    };
    const observer = new MutationObserver(changes => {
      if (changes.some(change => change.type === 'attributes' || change.target === node)) update();
    });
    observer.observe(node, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-player-drawer', 'open', 'data-dragging', 'data-repeat'] });
    update();
    node.addEventListener('focusin', update);
    node.addEventListener('focusout', update);
    const events = ['click', 'keydown', 'focusin', 'wheel', 'input', 'gamepad-wake'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', release);
    for (const event of events) node.addEventListener(event, show);
    return () => {
      observer.disconnect();
      node.removeEventListener('focusin', update);
      node.removeEventListener('focusout', update);
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', release);
      for (const event of events) node.removeEventListener(event, show);
      setHolding(false);
    };
  }, [playingTitle, hidden, show]);
  return { stage, inactive: hidden || inactive, wake: show, hide, toggle };
}

export function PlaybackOutput({ player, onError }: {
  player: Pick<FilePlayback, 'systemFullscreen' | 'pictureInPicture'>;
  onError(reason: unknown): void;
}) {
  const t = useMessages();
  const { systemFullscreen } = player;
  if (!systemFullscreen) return null;
  return <fieldset className="audio-options"><legend>{t('player:output')}</legend>
    {systemFullscreen && <button onClick={() => void systemFullscreen().catch(onError)}>{t('player:systemFullscreen')}</button>}
  </fieldset>;
}

export function Transport(props: TransportProps) {
  const t = useMessages();
  const source = props.mediaId ?? props.video;
  useLayoutEffect(() => {
    const video = props.video;
    if (!video) return;
    const events = new AbortController();
    observeVideoCues(video, events.signal, (cues, showing) => {
      // Move only plain dialogue. A positioned cue can be labelling a specific part of the picture.
      video.toggleAttribute('data-plain-captions', showing &&
        cues.every(cue => cue.line === 'auto' && !cue.vertical && !cue.region));
    });
    return () => { events.abort(); video.removeAttribute('data-plain-captions'); };
  }, [props.video]);
  const brightness = useMemo(() => brightnessControl(), [source]);
  useLayoutEffect(() => () => brightness.release(), [brightness]);
  return <CorePlayer {...props} t={t} brightness={brightness} previewLoader={watchMatroskaPreviews} sheetImage={NetworkImage} />;
}
