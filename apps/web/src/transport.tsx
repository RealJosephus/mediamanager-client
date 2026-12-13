import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { TimelineScrubber, seekTarget, type TimelineProps } from './timeline-scrubber';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useEffectEvent, useRef } from 'react';
import type { FilePlayback } from './file-player';

export function useIdleControls(playingTitle: string | null | undefined) {
  const stage = useRef<HTMLElement>(null);
  const { inactive, wake: show } = useIdleOverlay(playingTitle);
  useEffect(() => {
    const node = stage.current;
    if (!node || !playingTitle) return;
    node.style.setProperty('--overlay-fade', overlayFadeMs + 'ms');
    // Keep the tap's original hit target until the browser has dispatched its click.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(); };
    const events = ['click', 'keydown', 'focusin', 'wheel', 'input'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    for (const event of events) node.addEventListener(event, show);
    show();
    return () => {
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      for (const event of events) node.removeEventListener(event, show);
    };
  }, [playingTitle, show]);
  return { stage, inactive, wake: show };
}

import { Icon } from './icon';
export { Icon } from './icon';

export interface TransportState {
  time: number;
  duration: number;
  seekable?: boolean;
  paused: boolean;
  ended: boolean;
}

interface Props extends TimelineProps {
  state: TransportState;
  immersive: boolean;
  wake(): void;
  onToggle(): void;
  onFull(): void;
  onStop(): void;
}

export function PlaybackOutput({ player, onError }: {
  player: Pick<FilePlayback, 'systemFullscreen' | 'pictureInPicture'>;
  onError(reason: unknown): void;
}) {
  const t = useMessages();
  const { systemFullscreen, pictureInPicture } = player;
  if (!systemFullscreen && !pictureInPicture) return null;
  return <fieldset className="audio-options"><legend>{t('player:output')}</legend>
    {systemFullscreen && <button onClick={() => void systemFullscreen().catch(onError)}>{t('player:systemFullscreen')}</button>}
    {pictureInPicture && <button onClick={() => void pictureInPicture().catch(onError)}>{t('player:pictureInPicture')}</button>}
  </fieldset>;
}

function useTransportKeys({ state, mediaId, video, chapters, onToggle, onSeek, onStop, onFull, wake }: Props) {
  const toolbar = useRef<HTMLDivElement>(null);
  const pending = useRef<{ source: Props['mediaId'] | Props['video']; at: number; target: number; expires: number } | null>(null);
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    const controls = toolbar.current, stage = controls?.parentElement;
    if (!controls || !stage || stage.closest('[inert], [hidden]') || document.hidden ||
      event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      [...document.querySelectorAll('dialog[open], [aria-modal="true"], [role="listbox"], [data-player-drawer="open"]')]
        .some(layer => !layer.contains(stage))) return;
    const target = event.target;
    if (target instanceof Element && target !== document.body && target !== document.documentElement) {
      if (!stage.contains(target) || target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], summary, a')) return;
      if (target.closest('button, [role="button"], [role="switch"]') && (!controls.contains(target) || event.key === ' ')) return;
    }
    const key = event.key.toLowerCase();
    const source = mediaId ?? video;
    const { duration, time, paused, ended } = state;
    const consume = () => { event.preventDefault(); wake(); };
    switch (key) {
      case ' ':
      case 'k':
      case 'mediaplaypause':
      case 'mediaplay':
      case 'mediapause':
        consume();
        if (event.repeat || (key === 'mediaplay' && !paused && !ended) || (key === 'mediapause' && (paused || ended))) return;
        onToggle(); return;
      case 'f':
      case 'mediastop':
        consume();
        if (!event.repeat) (key === 'f' ? onFull : onStop)();
        return;
    }
    if (state.seekable === false || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(time)) return;
    const previous = pending.current, now = performance.now();
    const base = previous && source === previous.source && previous.expires > now &&
      (Math.abs(time - previous.at) < 1 || Math.abs(time - previous.target) < 0.1) ? previous.target : time;
    const next = seekTarget(key, base, duration, chapters, getComputedStyle(controls).direction === 'rtl', event.shiftKey);
    if (next === undefined) return;
    consume();
    pending.current = { source, at: time, target: next, expires: now + 1000 };
    onSeek(next);
  });
  useEffect(() => {
    const cancel = () => { pending.current = null; };
    const handler = (event: KeyboardEvent) => keydown(event);
    window.addEventListener('keydown', handler);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('focusin', cancel);
    return () => {
      window.removeEventListener('keydown', handler);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('focusin', cancel);
    };
  }, []);
  return toolbar;
}

export function Transport(props: Props) {
  const toolbar = useTransportKeys(props);
  const { state, immersive, onToggle, onFull, onStop } = props;
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  return <div className="controls" ref={toolbar}>
    <button title={playLabel} aria-label={playLabel} aria-keyshortcuts="Space K MediaPlayPause" onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} size={24} /></button>
    <span className="time">{formatPlaybackTime(state.time)}</span>
    <TimelineScrubber {...props} />
    <span className="time">{formatPlaybackTime(state.duration > 0 ? state.duration : NaN)}</span>
    <button title={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} aria-keyshortcuts="F" aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name={immersive ? 'shrink' : 'expand'} size={24} /></button>
    <button title={t('player:stop')} aria-label={t('player:stop')} aria-keyshortcuts="MediaStop" onClick={onStop}><Icon name="close" size={24} /></button>
  </div>;
}
