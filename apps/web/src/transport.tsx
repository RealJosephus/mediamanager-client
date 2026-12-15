import { rateSteps, usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { ChoiceMenu, rangeFillStyle } from './selection-controls';
import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { TimelineScrubber, seekTarget, type TimelineProps } from './timeline-scrubber';
import { useMessages } from '@mediamanager/i18n/react';
import { useTransportGestures } from './transport-gestures';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { FilePlayback } from './file-player';

export function PlaybackOpening({ cancel }: { cancel?: () => void }) {
  const t = useMessages();
  return <div className="playback-opening">
    <span role="status">{t('player:opening')}</span>
    {cancel && <button type="button" onClick={cancel}>{t('common:cancel')}</button>}
  </div>;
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
      current.closest('.player-strip, .controls, .center-transport') && !current.closest('dialog[open]')) current.blur();
  }, []);
  const hide = useCallback(() => {
    clearControlFocus();
    setHidden(true);
  }, [clearControlFocus]);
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
      tabbing && !!node.querySelector('.controls :focus, .player-strip :focus, .center-transport :focus, .skip-media-segment :focus'));
    const key = (event: KeyboardEvent) => {
      if (tabbing || event.key === 'Tab') {
        tabbing = event.key === 'Tab';
        update();
      }
    };
    const pointer = (event: PointerEvent) => {
      if (tabbing) { tabbing = false; update(); }
      if (event.type === 'pointerdown' && event.target instanceof Element && event.target.closest('.controls,.player-strip,.center-transport')) {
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
  return { stage, inactive: hidden || inactive, wake: show, hide };
}

import { PlayerIcon as Icon } from './icon';
import { boostCycle, rateLabel, skipSeconds } from '@mediamanager/plugin-sdk/player-osd';
import { feedbackStyles } from '@mediamanager/plugin-sdk/player-feedback';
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
  wake(): void;
  onToggle(): void;
  onFull(): void;
  onStop(): void;
  onNext?(): void;
  onPip?(): void;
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
        void levels.stepRate(key === '[' ? -0.5 : 0.5);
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

function LevelControls({ controller }: { controller?: LevelController }) {
  const t = useMessages(), { rate, volume, muted, failed } = usePlaybackLevels(controller);
  const speaker = useRef<HTMLSpanElement>(null);
  const touched = useRef(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (!expanded) return;
    const listeners = new AbortController();
    const closeOutside = (event: Event) => {
      if (!speaker.current?.contains(event.target as Node)) setExpanded(false);
    };
    document.addEventListener('pointerdown', closeOutside, { capture: true, signal: listeners.signal });
    document.addEventListener('focusin', closeOutside, { signal: listeners.signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setExpanded(false); }
    }, { capture: true, signal: listeners.signal });
    return () => listeners.abort();
  }, [expanded]);
  useLayoutEffect(() => { setExpanded(false); }, [controller]);
  const silent = !!muted || volume === 0;
  const effectiveVolume = muted ? 0 : (volume ?? 0);
  const muteLabel = t(silent ? 'player:unmute' : 'player:mute');
  return <>
    {controller && (muted !== undefined || volume !== undefined) && <span className="mm-vol-group" ref={speaker} data-volume-open={expanded || undefined}>
      <button aria-label={muteLabel} aria-keyshortcuts="M"
        onPointerDown={event => { touched.current = event.pointerType !== 'mouse'; }}
        onClick={event => {
          if (touched.current && event.detail && volume !== undefined) {
            setExpanded(true);
            if (!expanded && !silent) return;
          }
          void controller.toggleMute();
        }}>
        <Icon name={silent ? 'mute' : 'volume'} size={24} />
      </button>
      {volume !== undefined && <span className="mm-vol-wrap">
        <span className="mm-vol-pct" aria-hidden="true">{effectiveVolume}</span>
        <input className="level-volume" type="range" min={0} max={100} step={1} aria-orientation="vertical"
          value={effectiveVolume} style={rangeFillStyle(effectiveVolume, 0, 100)}
          aria-label={t('player:volume')} aria-valuetext={String(effectiveVolume) + '%'}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            void controller.volume(effectiveVolume + (event.key === 'ArrowUp' ? 5 : -5));
          }}
          onChange={event => void controller.volume(event.currentTarget.valueAsNumber)} />
      </span>}
    </span>}
    <span className="transport-spacer" />
    {controller && rate !== undefined && <ChoiceMenu<number> hideLabel label={t('player:playbackSpeed')} value={rate} placeholder={rateLabel(rate)}
      choices={rateSteps(controller.maximum).reverse().map(value => ({ value, label: rateLabel(value) }))}
      onChange={rate => void controller.update({ rate })} />}
    {failed && <span className="level-error" role="alert">{t('player:levelFailed')}</span>}
  </>;
}

export function Transport(props: TransportProps) {
  const { state, immersive, onFull } = props;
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
  const { locked, lock, unlock, hint, swipe, level, pictureLight, skip } = useTransportGestures(toolbar, commands);
  const { boosting, rate } = usePlaybackLevels(props.levels);
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  const canSeek = state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0;
  const nextChapter = canSeek && props.chapters?.find(chapter => chapter.start > state.time && chapter.start <= state.duration);
  function skipButton(forward: boolean) {
    const seconds = skipSeconds;
    const label = t(forward ? 'player:forwardSeconds' : 'player:backSeconds', { value: seconds });
    return <button className="transport-skip" data-direction={forward ? 'forward' : 'back'} aria-label={label} title={label}
      onClick={() => skip(forward ? seconds : -seconds)}>
      <svg viewBox="0 0 32 32" width="30" height="30" fill="currentColor" aria-hidden="true">
        <path d="M17 1 9.5 6 17 11V7.5a9.5 9.5 0 1 1-9.17 5.57l-2.45-1.13A12.2 12.2 0 1 0 17 4.8Z" />
        <text x="16" y="21.5" textAnchor="middle" fontSize="12" fontWeight="750">{seconds}</text>
      </svg>
    </button>;
  }
  return <>
    <style href="mm-player-feedback" precedence="player">{feedbackStyles}</style>
    {pictureLight < 100 && <div className="picture-dimmer" aria-hidden="true" style={{ opacity: (100 - pictureLight) * .0085 }} />}
    {level && <div className="gesture-level" data-kind={level.kind} data-active={level.active || undefined}
      role="meter" aria-valuenow={level.value} aria-hidden={!level.active}
      aria-label={t(level.kind === 'brightness' ? 'player:brightness' : 'player:volume')}>
      <span style={{ '--level': level.value + '%' } as React.CSSProperties} />
      <Icon name={level.kind === 'brightness' ? 'sun' : level.value ? 'volume' : 'mute'} />
    </div>}
    {flash && <div key={flash} className="playback-flash" data-action={flash} hidden={locked || !!hint}
      aria-hidden="true" onAnimationEnd={() => setFlash(undefined)}><Icon name={flash} size={48} /></div>}
    {hint && <output className="transport-feedback" dir="auto">{hint}</output>}
    {swipe && <div className="seek-cancel" data-active={swipe.cancel || undefined} style={{ height: swipe.zone }}>
      <span>{t(swipe.cancel ? 'player:releaseToCancel' : 'player:swipeUpToCancel')}</span>
    </div>}
    {boosting && rate && !locked && !state.paused && !state.ended &&
      <output className="playback-boost" style={{ '--boost-cycle': boostCycle(rate) } as React.CSSProperties}>
        <span>{t('player:speedBoost')}</span><b className="sr-only"> {rateLabel(rate)}</b>
      </output>}
    {!locked && <div className="center-transport" role="group" aria-label={t('player:mediaPlayer')}>
      {canSeek && skipButton(false)}
      <button className="picture-play" aria-label={t(state.ended ? 'player:replayVideo' : state.paused ? 'player:playVideo' : 'player:pauseVideo')} onClick={onToggle}>
        <Icon name={state.paused || state.ended ? 'play' : 'pause'} size={32} /></button>
      {canSeek && skipButton(true)}
    </div>}
    {locked && <div className="locked-actions">
      <button onClick={unlock}><Icon name="unlock" size={20} />{t('player:unlockControls')}</button>
    </div>}
    <div className="controls" ref={toolbar}>
    <div className="timeline-row">
      <TimelineScrubber {...props} swipeTime={swipe?.cancel ? state.time : swipe?.seconds} />
    </div>
    <div className="transport-row">
    {canSeek && skipButton(false)}
    <button title={playLabel} aria-label={playLabel} aria-keyshortcuts="Space K MediaPlayPause" onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} size={27} /></button>
    {canSeek && skipButton(true)}
    {props.onNext ? <button className="next-episode" aria-label={t('library:nextEpisode')} title={t('library:nextEpisode')}
      onClick={props.onNext}><Icon name="next" size={23} /></button> : nextChapter && <button className="next-chapter" aria-label={t('player:nextChapter')} title={t('player:nextChapter')}
      aria-keyshortcuts="PageUp" onClick={() => props.onSeek(nextChapter.start)}><Icon name="next" /></button>}
    <LevelControls controller={props.levels} />
    <span className="transport-menus" />
    {navigator.maxTouchPoints > 0 && <button className="transport-lock" aria-label={t('player:lockControls')} title={t('player:lockControls')} onClick={lock}><Icon name="lock" size={20} /></button>}
    {props.onPip && <button className="picture-in-picture" title={t('player:pictureInPicture')} aria-label={t('player:pictureInPicture')}
      onClick={props.onPip}><Icon name="pip" size={24} /></button>}
    <button title={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} aria-keyshortcuts="F" aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name={immersive ? 'shrink' : 'expand'} size={24} /></button>
    </div>
  </div></>;
}
