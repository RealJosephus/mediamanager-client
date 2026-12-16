import { usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { boostCycle, holdDelay, osdPaths, rateLabel, skipSeconds } from '@mediamanager/host-core/player-osd';
import type { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { TimelineScrubber, seekTarget, type TimelineProps } from './timeline-scrubber';
import { useTransportGestures } from './transport-gestures';
import { PlayerRate, type RateMenuChange } from './player-rate';

type Messages = ReturnType<typeof useMessages>;
function Icon({ name, size = 20 }: { name: keyof typeof osdPaths; size?: number }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false"
    className="icon mm-svg-icon" fill="currentColor" fillRule="evenodd" stroke="none">
    <path d={osdPaths[name]} />
  </svg>;
}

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


export interface CorePlayerProps extends TransportProps {
  t: Messages;
  title?: ReactNode;
  theater?: ReactNode;
  fullscreenPending?: boolean;
  brightness?: { read(): number | undefined; write(percent: number): void };
  embedded?: {
    surface: HTMLElement;
    busy(): boolean;
    back(): boolean;
    lock(unlock?: () => void): void;
    rateMenu: RateMenuChange;
  };
}

function useTransportKeys({ embedded, state, settings, levels, mediaId, video, chapters, onToggle, onSeek, onSkipBack: skipBack, onStop, onFull, wake }: CorePlayerProps) {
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
    const controls = toolbar.current, stage = controls?.closest('.stage, .native-stage');
    if (!controls || !stage || stage.closest('[inert], [hidden]') || document.hidden ||
      event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (stage.querySelector('.player-rate[open], .playback-context')) return;
    if (embedded && event.key === 'Escape' && embedded.back()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (stage.hasAttribute('data-controls-locked') || embedded?.busy() ||
      (!embedded && [...document.querySelectorAll('dialog[open], [aria-modal="true"], [role="listbox"], [data-player-drawer="open"]')]
        .some(layer => !layer.contains(stage)))) return;
    const target = event.composedPath()[0];
    if (target instanceof Element && target !== document.body && target !== document.documentElement) {
      if (!stage.contains(target) || target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], summary, a')) return;
      if (target.closest('button, [role="button"], [role="switch"]') && (event.key === ' ' ||
          target.closest('.choice-trigger') && ['ArrowDown', 'ArrowUp'].includes(event.key) ||
          !controls.contains(target) && !target.closest('.player-tools'))) return;
    }
    const key = event.key.toLowerCase();
    const source = mediaId ?? video;
    const { duration, time, paused, ended } = state;
    const consume = () => { event.preventDefault(); if (embedded) event.stopImmediatePropagation(); wake(); };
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
        else space.current = { timer: window.setTimeout(() => held(), holdDelay) };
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
    window.addEventListener('keydown', handler, !!embedded);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('focusin', cancel);
    return () => {
      window.removeEventListener('keydown', handler, !!embedded);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('focusin', cancel);
    };
  }, [embedded]);
  return toolbar;
}

function LevelControls({ controller, t }: { controller?: LevelController; t: Messages }) {
  const { volume, muted, failed } = usePlaybackLevels(controller);
  const speaker = useRef<HTMLSpanElement>(null);
  const touched = useRef(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (!expanded) return;
    const listeners = new AbortController();
    const closeOutside = (event: Event) => {
      if (!speaker.current || !event.composedPath().includes(speaker.current)) setExpanded(false);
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
    {controller && (muted !== undefined || volume !== undefined) && <span className="mm-vol-group" ref={speaker}
      onPointerEnter={event => { if (event.pointerType === 'mouse') setExpanded(true); }}
      onPointerLeave={event => { if (event.pointerType === 'mouse') setExpanded(false); }}
      data-volume-open={expanded || undefined}>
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
          value={effectiveVolume} style={{ '--range-pct': effectiveVolume + '%' } as React.CSSProperties}
          aria-label={t('player:volume')} aria-valuetext={String(effectiveVolume) + '%'}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            void controller.volume(effectiveVolume + (event.key === 'ArrowUp' ? 5 : -5));
          }}
          onChange={event => void controller.volume(event.currentTarget.valueAsNumber)} />
      </span>}
    </span>}
    {failed && <span className="level-error" role="alert">{t('player:levelFailed')}</span>}
  </>;
}

export function SkipButton({ label, forward, seconds = skipSeconds, skip }: {
  label: string; forward?: boolean; seconds?: number; skip(seconds: number): void;
}) {
  return <button type="button" className="transport-skip" data-direction={forward ? 'forward' : 'back'}
    aria-label={label} title={label} onClick={() => skip(forward ? seconds : -seconds)}>
    <svg viewBox="0 0 32 32" width={30} height={30} fill="currentColor" aria-hidden="true">
      <path d="M17 1 9.5 6 17 11V7.5a9.5 9.5 0 1 1-9.17 5.57l-2.45-1.13A12.2 12.2 0 1 0 17 4.8Z" />
      <text x={16} y={21.5} textAnchor="middle" fontSize={12} fontWeight={750}>{seconds}</text>
    </svg>
  </button>;
}

// One context menu, scoped to this picture. The site may have a native
// editor or its own context menu immediately outside the player.
function PlaybackContext({ toolbar, commands, playLabel, fullLabel }: {
  toolbar: React.RefObject<HTMLDivElement | null>; commands: CorePlayerProps; playLabel: string; fullLabel: string;
}) {
  const [point, setPoint] = useState<{ x: number; y: number; keyboard: boolean }>();
  const menu = useRef<HTMLDivElement>(null);
  const { t, levels, state, onFull, onToggle, immersive } = commands;
  const current = usePlaybackLevels(levels);
  const wake = useEffectEvent(() => commands.wake());
  useEffect(() => {
    const stage = toolbar.current?.closest<HTMLElement>('.stage,.native-stage');
    if (!stage) return;
    function show(event: MouseEvent) {
      const target = event.composedPath()[0];
      if (!stage || event.defaultPrevented || !(target instanceof Element) ||
          target.closest('input,textarea,select,a,[contenteditable],.player-drawer,.cover,dialog,.player-diagnostics')) return;
      event.preventDefault();
      event.stopPropagation();
      const box = stage.getBoundingClientRect();
      const keyboard = !event.clientX && !event.clientY;
      wake();
      setPoint({ keyboard, x: keyboard ? box.width / 2 : event.clientX - box.left,
        y: keyboard ? box.height / 2 : event.clientY - box.top });
    }
    stage.addEventListener('contextmenu', show, true);
    return () => stage.removeEventListener('contextmenu', show, true);
  }, [toolbar]);
  useLayoutEffect(() => {
    const node = menu.current;
    const stage = node?.parentElement;
    if (!point || !node || !stage) return;
    const x = point.x, y = point.y;
    const maxX = stage.clientWidth - node.offsetWidth - 6, maxY = stage.clientHeight - node.offsetHeight - 6;
    node.style.left = Math.max(6, Math.min(maxX, x + 3 <= maxX ? x + 3 : x - node.offsetWidth - 3)) + 'px';
    node.style.top = Math.max(6, Math.min(maxY, y + 3 <= maxY ? y + 3 : y - node.offsetHeight - 3)) + 'px';
    const previous = (node.getRootNode() as ShadowRoot | Document).activeElement;
    const buttons = [...node.querySelectorAll<HTMLButtonElement>('button:enabled')];
    (point.keyboard ? buttons[0] : node)?.focus({ preventScroll: true });
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const close = () => setPoint(undefined);
    window.addEventListener('keydown', e => {
      const i = buttons.indexOf((node.getRootNode() as ShadowRoot | Document).activeElement as HTMLButtonElement);
      if (e.key === 'Escape' || e.key === 'Tab') {
        close();
        if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
      } else if (['Home', 'End', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
        const index = e.key === 'Home' ? 0 : e.key === 'End' || e.key === 'ArrowUp' && i < 0 ? buttons.length - 1
          : (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[index]?.focus({ preventScroll: true });
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, options);
    window.addEventListener('pointerdown', e => {
      if (e.composedPath().includes(node)) return;
      if (e.button === 0 && e.composedPath().includes(stage)) { e.stopImmediatePropagation(); e.preventDefault(); }
      close();
    }, options);
    window.addEventListener('resize', close, options);
    window.addEventListener('blur', close, options);
    window.addEventListener('scroll', e => { if (e.target !== node) close(); }, options);
    return () => controller.abort();
  }, [point]);
  const stage = toolbar.current?.closest<HTMLElement>('.stage,.native-stage');
  if (!stage || !point) return null;
  const item = (name: keyof typeof osdPaths, label: string, run: () => void, key?: string) =>
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setPoint(undefined); run(); }}>
      <Icon name={name} size={17} /><span>{label}</span>{key && <kbd aria-hidden="true">{key}</kbd>}
    </button>;
  return createPortal(<div className="playback-context" role="menu" aria-label={t('player:playbackSettings')}
    ref={menu} tabIndex={-1} onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
    {item(state.paused || state.ended ? 'play' : 'pause', playLabel, onToggle, 'K')}
    {levels && current.muted !== undefined && item(current.muted ? 'volume' : 'mute',
      t(current.muted ? 'player:unmute' : 'player:mute'), () => void levels.toggleMute(), 'M')}
    {levels && current.rate !== undefined && !commands.liveLabel && item('speed', t('player:playbackSpeed'),
      () => toolbar.current?.querySelector<HTMLButtonElement>('.choice-trigger')?.click(), rateLabel(current.rate))}
    <hr />
    {item('info', t('player:statistics'), () => stage.dispatchEvent(new CustomEvent('player-action', { detail: 'i', cancelable: true })), 'I')}
    {commands.onPip && item('pip', t('player:pictureInPicture'), commands.onPip)}
    {item(immersive ? 'shrink' : 'expand', fullLabel, onFull, 'F')}
  </div>, stage);
}

/** All media backends drive this tree. Adapters supply capabilities and contextual panels. */
export function CorePlayer(props: CorePlayerProps) {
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
  useLayoutEffect(() => {
    if (locked || boosting || hint) setFlash(undefined);
  }, [locked, boosting, hint]);
  const { t } = props;
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  const canSeek = state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0;
  const nextChapter = canSeek && props.chapters?.find(chapter => chapter.start > state.time && chapter.start <= state.duration);
  const fullLabel = immersive ? t('player:exitImmersive') : t('player:enterImmersive');
  const backLabel = t('player:backSeconds', { value: skipSeconds });
  const forwardLabel = t('player:forwardSeconds', { value: skipSeconds });
  return <>
    {!locked && <PlaybackContext toolbar={toolbar} commands={commands} playLabel={playLabel} fullLabel={fullLabel} />}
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
    {!props.embedded && !locked && <div className="center-transport" role="group" aria-label={t('player:mediaPlayer')}>
      {canSeek && <SkipButton label={backLabel} skip={skip} />}
      <button className="picture-play" aria-label={t(state.ended ? 'player:replayVideo' : state.paused ? 'player:playVideo' : 'player:pauseVideo')} onClick={onToggle}>
        <Icon name={state.paused || state.ended ? 'play' : 'pause'} size={32} /></button>
      {canSeek && <SkipButton label={forwardLabel} forward skip={skip} />}
    </div>}
    {locked && <div className="locked-actions">
      <button onClick={unlock}><Icon name="unlock" size={20} />{t('player:unlockControls')}</button>
    </div>}
    <div className="controls" ref={toolbar}>
      {props.title}
      <div className="timeline-row">
        <TimelineScrubber {...props} swipeTime={swipe?.cancel ? state.time : swipe?.seconds} />
      </div>
      <div className="transport-row">
        {canSeek && <SkipButton label={backLabel} skip={skip} />}
        <button type="button" className="transport-play" title={playLabel} aria-label={playLabel}
          aria-keyshortcuts="Space K MediaPlayPause" onClick={onToggle}>
          <Icon name={state.paused || state.ended ? 'play' : 'pause'} size={27} />
        </button>
        {canSeek && <SkipButton label={forwardLabel} forward skip={skip} />}
        {props.onNext ? <button className="next-episode" aria-label={t('library:nextEpisode')} title={t('library:nextEpisode')}
          onClick={props.onNext}><Icon name="next" size={23} /></button> :
          nextChapter && <button className="next-chapter" aria-label={t('player:nextChapter')} title={t('player:nextChapter')}
            aria-keyshortcuts="PageUp" onClick={() => props.onSeek(nextChapter.start)}><Icon name="next" /></button>}
        <LevelControls controller={props.levels} t={t} />
        <span className="transport-spacer" />
        {props.levels && !props.liveLabel && <PlayerRate controller={props.levels} label={t('player:playbackSpeed')}
          back={t('player:siteBack')} onMenu={props.embedded?.rateMenu} />}
        <span className="transport-menus" />
        {navigator.maxTouchPoints > 0 && <button className="transport-lock" aria-label={t('player:lockControls')}
          title={t('player:lockControls')} onClick={lock}><Icon name="lock" size={20} /></button>}
        {props.onPip && <button className="picture-in-picture" title={t('player:pictureInPicture')}
          aria-label={t('player:pictureInPicture')} onClick={props.onPip}><Icon name="pip" size={24} /></button>}
        {props.theater}
        <button disabled={props.fullscreenPending} title={fullLabel} aria-keyshortcuts="F" aria-label={fullLabel}
          onClick={onFull}><Icon name={immersive ? 'shrink' : 'expand'} size={24} /></button>
      </div>
    </div>
  </>;
}
