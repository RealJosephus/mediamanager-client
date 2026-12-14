import { rateSteps, usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { ChoiceMenu, rangeFillStyle } from './selection-controls';
import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { TimelineScrubber, seekTarget, type TimelineProps } from './timeline-scrubber';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useTransportGestures } from './transport-gestures';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { FilePlayback } from './file-player';

export function useIdleControls(playingTitle: string | null | undefined) {
  const stage = useRef<HTMLElement>(null);
  const [holding, setHolding] = useState(false);
  const { inactive, wake } = useIdleOverlay(holding ? null : playingTitle);
  const [hidden, setHidden] = useState(false);
  const show = useCallback(() => { setHidden(false); wake(); }, [wake]);
  const hide = useCallback(() => {
    const current = document.activeElement;
    if (current instanceof HTMLElement && stage.current?.contains(current)) current.blur();
    setHidden(true);
  }, []);
  useLayoutEffect(() => { setHidden(false); }, [playingTitle]);
  useEffect(() => {
    const node = stage.current;
    if (!node || !playingTitle && !hidden) return;
    node.style.setProperty('--overlay-fade', overlayFadeMs + 'ms');
    // Keep the tap's original hit target until the browser has dispatched its click.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(); };
    const update = () => setHolding(!!node.querySelector(
      '[data-player-drawer="open"], dialog[open], [data-dragging=true], .controls :focus-visible, ' +
      '.player-strip :focus-visible, .center-transport :focus-visible, .skip-media-segment :focus-visible, :scope > [role=alert]'));
    const observer = new MutationObserver(changes => {
      if (changes.some(change => change.type === 'attributes' || change.target === node)) update();
    });
    observer.observe(node, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-player-drawer', 'open', 'data-dragging'] });
    update();
    node.addEventListener('focusin', update);
    node.addEventListener('focusout', update);
    const events = ['click', 'keydown', 'focusin', 'wheel', 'input', 'gamepad-wake'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    for (const event of events) node.addEventListener(event, show);
    return () => {
      observer.disconnect();
      node.removeEventListener('focusin', update);
      node.removeEventListener('focusout', update);
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      for (const event of events) node.removeEventListener(event, show);
    };
  }, [playingTitle, hidden, show]);
  return { stage, inactive: hidden || inactive, wake: show, hide };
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

export interface TransportProps extends TimelineProps {
  hide(): void;
  levels?: LevelController;
  state: TransportState;
  immersive: boolean;
  stopInHeader?: boolean;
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

function useTransportKeys({ state, settings, levels, mediaId, video, chapters, onToggle, onSeek, onSkipBack: skipBack, onStop, onFull, wake }: TransportProps) {
  const toolbar = useRef<HTMLDivElement>(null);
  const pending = useRef<{ source: TransportProps['mediaId'] | TransportProps['video']; at: number; target: number; expires: number } | null>(null);
  const space = useRef<{ timer: number; release?: () => void } | undefined>(undefined);
  const endSpace = useEffectEvent((toggle: boolean) => {
    const press = space.current;
    if (!press) return;
    space.current = undefined;
    window.clearTimeout(press.timer);
    if (press.release) press.release();
    else if (toggle) onToggle();
  });
  const held = useEffectEvent(() => {
    const press = space.current;
    if (press && !state.paused && !state.ended && !document.hidden) {
      press.release = levels?.hold();
      wake();
    }
  });
  useEffect(() => {
    const cancel = () => endSpace(false);
    const release = (event: KeyboardEvent) => {
      if (event.key !== ' ' || !space.current) return;
      event.preventDefault();
      endSpace(!event.isComposing && !document.hidden && document.hasFocus());
    };
    window.addEventListener('keyup', release, true);
    window.addEventListener('blur', cancel);
    window.addEventListener('pagehide', cancel);
    document.addEventListener('visibilitychange', cancel);
    document.addEventListener('focusin', cancel);
    return () => {
      cancel();
      window.removeEventListener('keyup', release, true);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pagehide', cancel);
      document.removeEventListener('visibilitychange', cancel);
      document.removeEventListener('focusin', cancel);
    };
  }, [levels, mediaId, video]);
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    const controls = toolbar.current, stage = controls?.parentElement;
    if (!controls || !stage || stage.hasAttribute('data-controls-locked') || stage.closest('[inert], [hidden]') || document.hidden ||
      event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      [...document.querySelectorAll('dialog[open], [aria-modal="true"], [role="listbox"], [data-player-drawer="open"]')]
        .some(layer => !layer.contains(stage))) return;
    const target = event.target;
    if (target instanceof Element && target !== document.body && target !== document.documentElement) {
      if (!stage.contains(target) || target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], summary, a')) return;
      if (target.closest('button, [role="button"], [role="switch"]') && (event.key === ' ' || !controls.contains(target) && !target.closest('.player-tools'))) return;
    }
    const key = event.key.toLowerCase();
    const source = mediaId ?? video;
    const { duration, time, paused, ended } = state;
    const consume = () => { event.preventDefault(); wake(); };
    switch (key) {
      case 'c':
      case 'd':
      case 'i':
        if (!event.repeat && !stage.dispatchEvent(new CustomEvent('player-action', { detail: key, cancelable: true }))) consume();
        return;
      case 'arrowup':
      case 'arrowdown': {
        const value = levels?.read();
        if (!levels || value?.volume === undefined) return;
        consume();
        void levels.volume((value.muted ? 0 : value.volume) + (key === 'arrowup' ? 5 : -5));
        return;
      }
      case 'm':
        if (levels?.read().muted === undefined) return;
        consume();
        if (!event.repeat) void levels.toggleMute();
        return;
      case '[':
      case ']':
        if (levels?.read().rate === undefined) return;
        consume();
        void levels.stepRate(key === '[' ? -0.25 : 0.25);
        return;
      case ' ':
        consume();
        if (event.repeat || space.current) return;
        if (paused || ended || levels?.read().rate === undefined) onToggle();
        else space.current = { timer: window.setTimeout(() => held(), 400) };
        return;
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
    const next = seekTarget(key, base, duration, chapters, getComputedStyle(controls).direction === 'rtl', event.shiftKey, settings);
    if (next === undefined) return;
    consume();
    pending.current = { source, at: time, target: next, expires: now + 1000 };
    onSeek(next);
    if (next < base && ['arrowleft', 'arrowright', 'j'].includes(key)) skipBack?.(base - next);
  });
  useLayoutEffect(() => {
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

function LevelControls({ controller, time, duration }: { controller?: LevelController; time: string; duration: string }) {
  const t = useMessages(), { rate, volume, muted, failed } = usePlaybackLevels(controller);
  const silent = !!muted || volume === 0;
  const effectiveVolume = muted ? 0 : (volume ?? 0);
  const muteLabel = t(silent ? 'player:unmute' : 'player:mute');
  return <>
    {controller && muted !== undefined && <button aria-label={muteLabel} title={muteLabel} aria-keyshortcuts="M"
      onClick={() => void controller.toggleMute()}><Icon name={silent ? 'mute' : 'volume'} size={24} /></button>}
    {controller && volume !== undefined && <span className="mm-vol-wrap">
      <input className="level-volume" type="range" min={0} max={100} step={1}
        value={effectiveVolume} style={rangeFillStyle(effectiveVolume, 0, 100)}
        aria-label={t('player:volume')} aria-valuetext={String(effectiveVolume) + '%'}
        onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          void controller.volume(effectiveVolume + (event.key === 'ArrowUp' ? 5 : -5));
        }}
        onChange={event => void controller.volume(event.currentTarget.valueAsNumber)} />
      <span className="mm-vol-pct" aria-hidden="true">{effectiveVolume}%</span>
    </span>}
    <span className="time transport-clock" dir="ltr">{time}<span> / {duration}</span></span>
    <span className="transport-spacer" />
    {controller && rate !== undefined && <ChoiceMenu<number> hideLabel compactGrid label={t('player:playbackSpeed')} value={rate}
      choices={rateSteps(controller.maximum).map(value => ({ value, label: String(value) + '×' }))}
      onChange={rate => void controller.update({ rate })} />}
    {failed && <span className="level-error" role="alert">{t('player:levelFailed')}</span>}
  </>;
}

export function Transport(props: TransportProps) {
  const { state, immersive, onFull, onStop } = props;
  const source = props.mediaId ?? props.video;
  const requested = useRef<{ source: typeof source; paused: boolean } | null>(null);
  const [flash, setFlash] = useState<'play' | 'pause'>();
  const onToggle = () => {
    requested.current = { source, paused: !state.paused && !state.ended };
    props.onToggle();
  };
  // Only confirm a user command once the decoder has actually changed state.
  useLayoutEffect(() => {
    const action = requested.current;
    requested.current = null;
    setFlash(action && action.source === source && !state.ended && action.paused === state.paused
      ? state.paused ? 'pause' : 'play' : undefined);
  }, [source, state.paused, state.ended]);
  const commands = { ...props, onToggle };
  const toolbar = useTransportKeys(commands);
  const { locked, lock, unlock, hint } = useTransportGestures(toolbar, commands);
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  const time = formatPlaybackTime(state.time), duration = formatPlaybackTime(state.duration > 0 ? state.duration : NaN);
  const canSeek = state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0;
  const nextChapter = canSeek && props.chapters?.find(chapter => chapter.start > state.time && chapter.start <= state.duration);
  function skipButton(forward: boolean) {
    const seconds = forward ? props.settings?.skipForwardSeconds ?? 30 : props.settings?.skipBackSeconds ?? 10;
    return <button aria-label={t(forward ? 'player:forwardSeconds' : 'player:backSeconds', { value: seconds })} onClick={() => {
      const target = Math.min(state.duration, Math.max(0, state.time + (forward ? seconds : -seconds)));
      props.onSeek(target);
      if (target < state.time) props.onSkipBack?.(state.time - target);
    }}><bdi>{forward ? '+' : '−'}{seconds}</bdi></button>;
  }
  const stop = <button title={t('player:stop')} aria-label={t('player:stop')} aria-keyshortcuts="MediaStop" onClick={onStop}><Icon name="stop" size={21} /></button>;
  return <>
    {flash && <div key={flash} className="playback-flash" data-action={flash} hidden={locked || !!hint}
      aria-hidden="true" onAnimationEnd={() => setFlash(undefined)}><Icon name={flash} size={48} /></div>}
    {hint && <output className="transport-feedback" dir="auto">{hint}</output>}
    {!hint && !locked && <div className="center-transport" role="group" aria-label={t('player:mediaPlayer')}>
      {canSeek && skipButton(false)}
      <button className="picture-play" aria-label={t(state.ended ? 'player:replayVideo' : state.paused ? 'player:playVideo' : 'player:pauseVideo')} onClick={onToggle}>
        <Icon name={state.paused || state.ended ? 'play' : 'pause'} size={32} /></button>
      {canSeek && skipButton(true)}
    </div>}
    {locked && <div className="locked-actions">
      <button aria-label={t('player:unlockControls')} title={t('player:unlockControls')} onClick={unlock}><Icon name="unlock" size={24} /></button>
      {stop}
    </div>}
    <div className="controls" ref={toolbar}>
    <div className="timeline-row">
      <span className="time">{time}</span>
      <TimelineScrubber {...props} />
      <span className="time">{duration}</span>
    </div>
    <div className="transport-row">
    <button title={playLabel} aria-label={playLabel} aria-keyshortcuts="Space K MediaPlayPause" onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} size={24} /></button>
    {(!props.stopInHeader || immersive) && stop}
    {nextChapter && <button className="next-chapter" aria-label={t('player:nextChapter')} title={t('player:nextChapter')}
      aria-keyshortcuts="PageUp" onClick={() => props.onSeek(nextChapter.start)}><Icon name="next" /></button>}
    <LevelControls controller={props.levels} time={time} duration={duration} />
    <span className="transport-menus" />
    {navigator.maxTouchPoints > 0 && <button className="transport-lock" aria-label={t('player:lockControls')} title={t('player:lockControls')} onClick={lock}><Icon name="lock" size={24} /></button>}
    <button title={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} aria-keyshortcuts="F" aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name={immersive ? 'shrink' : 'expand'} size={24} /></button>
    </div>
  </div></>;
}
