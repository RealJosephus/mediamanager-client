import { useBackAction } from '@mediamanager/app-state/back-stack';
import { PlayerOsd, playerPanels, panelOrder as order, type OsdActions, type PlayerPanel as Group } from '@mediamanager/app-state/player-controls';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { chapterIndexAt, chapterName, chapterTitleAt } from '@mediamanager/app-state/timeline';
import type { PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject } from 'react';
import { PlayerIcon as Icon } from './icon';
import { HoverTitle } from './hover-title';
import { MediaImage } from './media-image';
import { useDevicePreferences } from './device-preferences';
import { ChoiceMenu, moveMenuFocus, revealPlayerSection, useCenteredCurrentFocus } from './selection-controls';
import { OsdPanelButton, osdControls, playerHeader, useOsdLayout } from './core-player';
import { Transport, type TransportProps } from './transport';
import { anchorPanel, observePanelSize, playerPanelButton } from './anchored-panel';
import './player-panels.css';

type Stage = RefObject<HTMLElement | null>;
const StageContext = createContext<Stage | null>(null);
export const usePanelStage = () => useContext(StageContext);
const ClosePanelContext = createContext<(() => void) | undefined>(undefined);
export const useClosePlayerPanel = () => useContext(ClosePanelContext);

/** Attach only capabilities that this decoder actually exposes. */
export function usePlayerAction(key: 'c' | 'd' | 'i', action?: () => void, ownStage?: Stage) {
  const context = usePanelStage(), stage = ownStage ?? context;
  const current = useRef(action);
  useLayoutEffect(() => { current.current = action; });
  useLayoutEffect(() => {
    const node = stage?.current;
    if (!node) return;
    function pressed(event: Event) {
      if ((event as CustomEvent).detail !== key || event.defaultPrevented || !current.current) return;
      event.preventDefault();
      current.current();
    }
    node.addEventListener('player-action', pressed);
    return () => node.removeEventListener('player-action', pressed);
  }, [key, stage]);
}

type Props = Partial<Record<Group, ReactNode>> & {
  notices?: Partial<Record<Group, ReactNode>>;
  title: string; stage: Stage; leading?: ReactNode; files?: ReactNode; exitPlayback?(): void; exitImmersive?(): void; wake(): void;
  separateHeaderControls?: boolean;
  chapters?: readonly PlaybackChapter[];
  playback?: Omit<TransportProps, 'wake' | 'chapters' | 'header' | 'actions' | 'layout' | 'menuRef'>;
  logo?: string; episode?: string; audioOnly?: boolean; roomName?: string; onSyncPlay?(): void;
  renderEpisodes?(close: () => void): ReactNode;
  renderQueue?(close: () => void): ReactNode;
};

function ChapterList({ chapters, time, jump }: {
  chapters: readonly PlaybackChapter[]; time: number; jump(seconds: number): void;
}) {
  const t = useMessages(), index = chapterIndexAt(chapters, time);
  return <section className="panel-chapters" onKeyDown={moveMenuFocus}>
    {chapters.map((chapter, i) => <button key={i} aria-current={index === i ? 'true' : undefined}
      onClick={() => jump(chapter.start)}><time dir="ltr">{formatPlaybackTime(chapter.start)}</time>
      <bdi>{chapterName(chapter, i, t)}</bdi>{index === i && <Icon name="check" size={16} />}</button>)}</section>;
}

/** Panels stay mounted while hidden. Closing a drawer must not tear down the shader,
 * subtitle or comment sessions running on the current video. */
export function PlayerPanels(props: Props) {
  const { stage, title, exitPlayback, exitImmersive, files, wake, chapters, playback } = props;
  const playing = !!playback;
  const seek = playback && playback.state.seekable !== false && playback.state.duration > 0 ? playback.onSeek : undefined;
  const t = useMessages();
  const { direction } = useDevicePreferences();
  const canRotate = navigator.maxTouchPoints > 0 && ('__TAURI_INTERNALS__' in window || 'lock' in (screen.orientation ?? {}));
  const label = (group: Group) => t(playerPanels[group].label);
  const id = useId();
  const hasCast = !!props.cast;
  const hasEpisodes = !!props.renderEpisodes;
  const [active, setActive] = useState<Group>();
  const [expanded, setExpanded] = useState(false);
  const [fromDirectory, setFromDirectory] = useState(false);
  const [available, setAvailable] = useState<Group[]>([]);
  const [values, setValues] = useState<Partial<Record<Group, string>>>({});
  const { header, layout, transport, setTransport } = useOsdLayout(playing);
  const [directory, setDirectory] = useState<Group[]>([]);
  const activeButton = active && directory.includes(active) ? 'settings' : active;
  const drawer = useRef<HTMLElement>(null);
  const returnTo = useRef<Group | undefined>(undefined);
  const restore = useRef<string>(undefined);
  const touch = useRef<{ id: number; y: number } | null>(null);
  const close = useCallback(() => {
    restore.current = drawer.current?.dataset.menu;
    setActive(undefined);
    setExpanded(false);
    wake();
  }, [wake]);
  // An overlaid panel temporarily hides the trigger. Restore it after layout cleanup.
  useLayoutEffect(() => {
    if (active || !restore.current) return;
    if (stage.current) playerPanelButton(stage.current, restore.current)?.focus({ preventScroll: true });
    restore.current = undefined;
  }, [active, stage]);
  const episodePanel = useMemo(() => active === 'episodes' ? props.renderEpisodes?.(close) : null,
    [active, props.renderEpisodes, close]);
  function showDirectory() {
    returnTo.current = active;
    setFromDirectory(false);
    setActive('settings');
  }
  useBackAction('drawer', active ? fromDirectory ? showDirectory : close : undefined);
  const open = (group: Group, viaDirectory = false) => {
    wake();
    if (active === group || activeButton === group) return close();
    if (!viaDirectory) setExpanded(false);
    setFromDirectory(viaDirectory);
    setActive(group);
  };
  usePlayerAction('c', available.includes('tracks') ? () => open('tracks') : undefined, stage);
  useLayoutEffect(() => {
    const panel = drawer.current!;
    const refresh = () => {
      const current = order.filter(key => key === 'cast' ? hasCast : key === 'episodes' ? hasEpisodes : key === 'settings' ||
        Boolean(panel.querySelector('[data-group="' + key + '"]')?.childElementCount));
      setAvailable(old => old.join() === current.join() ? old : current);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    for (const section of panel.querySelectorAll('[data-group]')) observer.observe(section, { childList: true });
    return () => observer.disconnect();
  }, [stage, hasCast, hasEpisodes, playing]);
  // CSS can hide a shortcut when safe insets or rotation leave too little room.
  // Only surface that action in settings while it has no visible button.
  useLayoutEffect(() => {
    const strip = header.current!;
    const refresh = () => {
      const host = stage.current;
      if (!host) return;
      const groups = available.filter(item => item !== 'settings' && playerPanelButton(host, item)?.dataset.panel !== item);
      setDirectory(before => before.join() === groups.join() ? before : groups);
    };
    const observer = new ResizeObserver(refresh);
    observer.observe(strip);
    if (transport) observer.observe(transport);
    refresh();
    return () => observer.disconnect();
  }, [available, layout, transport, stage]);
  // The decoder-specific menus are mounted even while closed. Mirror their
  // confirmed, localized choices without starting a second playback session.
  useLayoutEffect(() => {
    if (active !== 'settings') return;
    const root = drawer.current!;
    const refresh = () => {
      const tracks = [...root.querySelectorAll('[data-group=tracks] .track-group :is(.choice-trigger span[dir], .static-track bdi)')];
      const toggle = root.querySelector('[data-group=comments] [role=switch]');
      const quality = root.querySelector('[data-group=quality] :is(.choice-trigger span[dir],fieldset > span)');
      setValues({
        tracks: tracks.map(node => node.textContent).join(' · '),
        comments: toggle ? t(toggle.getAttribute('aria-checked') === 'true' ? 'common:on' : 'common:off') : '',
        quality: quality?.textContent ?? '',
      });
    };
    const observer = new MutationObserver(refresh);
    for (const section of root.querySelectorAll('[data-group=tracks],[data-group=comments],[data-group=quality]')) {
      observer.observe(section, { subtree: true, childList: true, characterData: true, attributeFilter: ['aria-checked'] });
    }
    refresh();
    return () => observer.disconnect();
  }, [active, t]);
  useLayoutEffect(() => {
    const node = drawer.current, host = stage.current;
    if (!active || !node || !host) return;
    const trigger = playerPanelButton(host, active);
    if (!trigger) return;
    const width = active === 'quality' ? 248 : active === 'settings' || active === 'queue' ? 288 : 328;
    return anchorPanel(node, trigger, { player: host, width, height: active === 'comments' ? 432 : 368 });
  }, [active, stage, transport, available, layout]);
  const chapterList = useRef<HTMLDivElement>(null);
  useCenteredCurrentFocus(active === 'chapterList', chapterList, String(chapters?.length));
  useLayoutEffect(() => {
    if (!active || active === 'chapterList') return;
    const panel = drawer.current!;
    const section = panel.querySelector<HTMLElement>('[data-group="' + active + '"]')!;
    const restored = returnTo.current && panel.querySelector<HTMLElement>('[data-go="' + returnTo.current + '"]');
    returnTo.current = undefined;
    if (restored || !section.contains(panel.ownerDocument.activeElement)) (restored || panel).focus({ preventScroll: true });
    section.scrollTop = 0;
    // A room opens on its members and status. Keep the affected item next to
    // the recovery action when a queue update fails.
    const current = active !== 'room' || props.notices?.room ? section.querySelector<HTMLElement>('[aria-current=true]') : null;
    if (current) section.scrollTop = Math.max(0, current.getBoundingClientRect().top - section.getBoundingClientRect().top - 12);
    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLInputElement) || !section.contains(field)) return;
      const group = field.closest<HTMLElement>('.login-field, label, .track-delay');
      revealPlayerSection(group && group.offsetHeight + 12 <= section.clientHeight ? group : field, 'nearest');
    };
    const stop = observePanelSize(reveal, section);
    section.addEventListener('focusin', reveal);
    return () => { stop(); section.removeEventListener('focusin', reveal); };
  }, [active, available]);
  // A control can cease to exist on leaving immersive playback.
  useLayoutEffect(() => {
    if (active && !available.includes(active)) close();
  }, [active, available, close]);
  useEffect(() => {
    if (!active) return;
    const host = stage.current!;
    // Keep commands on the tool strip usable and consume the first tap on the picture.
    function outside(event: PointerEvent) {
      // Touch hit testing can snap a tap in the narrow outside margin into the menu.
      const target = event.pointerType === 'touch' ? document.elementFromPoint(event.clientX, event.clientY) : event.target;
      if (!(target instanceof Element) || drawer.current?.contains(target) ||
          target.closest('dialog[open]') && !target.closest('dialog[open]')?.contains(host) ||
          target.closest('.player-tools, .transport-menus')) return;
      if (target === host || target.closest('.surface')?.parentElement === host) {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [active, close, stage]);

  const actions: OsdActions = {};
  for (const group of available) {
    if (group === 'effects' || group === 'chapterList') continue;
    actions[group] = <OsdPanelButton panel={group} label={label(group)} controls={id}
      expanded={group === activeButton}
      shortcut={group === 'tracks' ? 'C' : undefined} open={() => open(group)}
      icon={group === 'headset' ? <Icon name={playerPanels.headset.icon} size={24} /> : undefined} />;
  }
  if (props.onSyncPlay) actions.room = <OsdPanelButton panel="room" label={label('room')} open={props.onSyncPlay} />;
  const subtitle = props.audioOnly ? chapterTitleAt(chapters, playback?.state.time ?? 0) : props.episode;
  const strip = playerHeader({
    ref: header, label: title, separate: props.separateHeaderControls,
    navigation: exitImmersive ? <button className="panel-button" aria-label={t('library:musicBack')} title={t('player:exitImmersive')}
      aria-description={t('player:exitImmersive')} onClick={exitImmersive}><Icon name="back" size={24} /></button>
      : exitPlayback && <button className="panel-button" aria-label={t('player:stop')} title={t('player:stop')}
        aria-keyshortcuts="MediaStop" onClick={exitPlayback}><Icon name="back" size={24} /></button>,
    artwork: props.logo ? {
      src: props.logo,
      render: (src, onError) => <span className="osd-brand"><MediaImage variant="logo" src={src} onError={onError} /></span>,
    } : undefined,
    title: <HoverTitle as="h1">{title}</HoverTitle>,
    subtitle: subtitle && <HoverTitle>{subtitle}</HoverTitle>,
    tools: <>{!exitImmersive && props.leading}{files}</>,
  });
  const osd = { header: strip, actions, layout };
  return <StageContext.Provider value={stage}><ClosePanelContext.Provider value={close}>
    {props.audioOnly && <div className="playback-backdrop audio-backdrop" aria-hidden="true" data-started={playing || undefined}>
      <div className="audio-record">{playing && <Icon name="music" size={40} />}</div>
    </div>}
    {playback ? <Transport {...playback} {...osd} wake={wake} chapters={chapters} menuRef={setTransport} /> : <PlayerOsd {...osd} controls={osdControls()} />}
    <section className="player-drawer" id={id} ref={drawer} role="dialog" tabIndex={-1} aria-label={label(active ?? 'settings')}
      data-player-drawer={active ? 'open' : 'closed'} data-menu={active} data-expanded={expanded} inert={!active} aria-hidden={!active}>
      <div className="player-drawer-title" onPointerDown={event => {
        if (event.pointerType === 'mouse' || (event.target as Element).closest('button')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        touch.current = { id: event.pointerId, y: event.clientY };
      }} onPointerCancel={() => { touch.current = null; }} onPointerUp={event => {
        if (touch.current?.id !== event.pointerId || !window.matchMedia('(orientation: portrait)').matches) return;
        const dy = event.clientY - touch.current.y;
        touch.current = null;
        if (dy < -40 && drawer.current?.hasAttribute('data-resizable')) setExpanded(true);
        if (dy > 40) { if (expanded) setExpanded(false); else close(); }
      }}>
        {fromDirectory && <button className="panel-button" aria-label={t('player:allControls')}
          title={t('player:allControls')} onClick={showDirectory}><Icon name="back" size={21} /></button>}
        <h2>{active === 'room' && props.roomName ? <HoverTitle>{props.roomName}</HoverTitle> : label(active ?? 'settings')}</h2>
        <button className="panel-button resize-panel" aria-expanded={expanded} aria-label={t(expanded ? 'player:reducePanel' : 'player:expandPanel')}
          onClick={() => setExpanded(!expanded)}><Icon name={expanded ? 'shrink' : 'expand'} size={20} /></button>
        <button className="panel-button close-panel" aria-label={t('common:close')} onClick={close}><Icon name="close" /></button>
      </div>
      {active && props.notices?.[active]}
      {order.map(group => <div data-group={group} key={group} hidden={active !== group}
        ref={group === 'chapterList' ? chapterList : undefined} data-scroll={group === 'chapterList' || undefined}>
        {group === 'settings' && active === 'settings' && directory.length > 0 && <div className="player-directory">{directory.map(item =>
          <button key={item} data-go={item} onClick={() => open(item, true)}><Icon name={playerPanels[item].icon} size={20} /><span>{label(item)}</span>
            {values[item] && <bdi title={values[item]} aria-hidden="true">{values[item]}</bdi>}
            <Icon name="chevron-right" size={16} /></button>)}</div>}
        {group === 'settings' && active === 'settings' && canRotate && <div className="track-group">
          <ChoiceMenu label={t('player:screenDirection')} hideLabel inlineLabel={t('player:screenDirection')}
            value={direction.value} onChange={direction.update} choices={[
              { value: 'auto', label: t('common:automatic') },
              { value: 'landscape', label: t('player:landscape') },
              { value: 'portrait', label: t('player:portrait') },
            ]} />
          {direction.failed && <p role="alert">{t('common:preferenceError')}</p>}
        </div>}
        {group === 'episodes' && episodePanel}
        {group === 'queue' && props.renderQueue?.(close)}
        {group === 'chapterList' && playback && seek && !!chapters?.length && <ChapterList chapters={chapters} time={playback.state.time}
          jump={seconds => { close(); seek(seconds); }} />}
        {(group !== 'cast' || active === 'cast') && props[group]}
      </div>)}
    </section>
  </ClosePanelContext.Provider></StageContext.Provider>;
}
