import { useBackAction } from '@mediamanager/app-state/back-stack';
import { panelAtBottom, playerLayout, sizePlayer } from '@mediamanager/host-core/player-osd';
import type { IconName } from '@mediamanager/design-tokens';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject } from 'react';
import { PlayerIcon as Icon } from './icon';
import { HoverTitle } from './hover-title';
import { MediaImage } from './media-image';
import { useDevicePreferences } from './device-preferences';
import { ChoiceMenu } from './selection-controls';
import { createPortal } from 'react-dom';
import { anchorPanel } from './anchored-panel';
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

const icons = { tracks: 'subtitles', comments: 'comments', effects: 'shader', headset: 'vr-headset', quality: 'quality',
  episodes: 'list-tree', queue: 'list-tree', chapterList: 'list-tree', settings: 'settings', room: 'people', cast: 'tv' } satisfies Record<string, IconName>;
type Group = keyof typeof icons;
const order = Object.keys(icons) as Group[];
type Props = Partial<Record<Group, ReactNode>> & {
  title: string; stage: Stage; leading?: ReactNode; files?: ReactNode; exitPlayback?(): void; exitImmersive?(): void; wake(): void;
  returnToDetail?: boolean; inlineDetail?: boolean;
  chapters?: readonly PlaybackChapter[]; time: number; seek?(seconds: number): void;
  logo?: string; episode?: string; onSyncPlay?(): void;
  renderEpisodes?(close: () => void): ReactNode;
  renderQueue?(close: () => void): ReactNode;
};

function ChapterList({ chapters, time, jump }: {
  chapters: readonly PlaybackChapter[]; time: number; jump(seconds: number): void;
}) {
  const t = useMessages();
  const next = chapters.findIndex(chapter => chapter.start > time);
  const index = (next < 0 ? chapters.length : next) - 1;
  return <section className="panel-chapters">
    {chapters.map((chapter, i) => <button key={i} aria-current={index === i ? 'true' : undefined}
      onClick={() => jump(chapter.start)}><time>{formatPlaybackTime(chapter.start)}</time>
      <bdi>{chapter.title || t('player:numberedChapter', { number: i + 1 })}</bdi></button>)}</section>;
}

/** Panels stay mounted while hidden. Closing a drawer must not tear down the shader,
 * subtitle or comment sessions running on the current video. */
export function PlayerPanels(props: Props) {
  const { stage, title, exitPlayback, exitImmersive, files, wake, chapters, seek, time } = props;
  const t = useMessages();
  const { direction } = useDevicePreferences();
  const canRotate = navigator.maxTouchPoints > 0 && ('__TAURI_INTERNALS__' in window || 'lock' in (screen.orientation ?? {}));
  const labels = { cast: t('library:cast'), room: t('library:syncPlay'), tracks: t('player:audioAndSubtitles'), comments: t('danmaku:title'), effects: t('player:effects'),
    headset: t('vr:headsetPlayback'), quality: t('library:quality'), queue: t('player:queue'), episodes: t('player:selectEpisode'),
    chapterList: t('player:chapters'), settings: t('player:playbackSettings') };
  const id = useId();
  const [failedLogo, setFailedLogo] = useState<string>();
  const hasCast = !!props.cast;
  const hasEpisodes = !!props.renderEpisodes;
  const [active, setActive] = useState<Group>();
  const [expanded, setExpanded] = useState(false);
  const [fromDirectory, setFromDirectory] = useState(false);
  const [available, setAvailable] = useState<Group[]>([]);
  const [values, setValues] = useState<Partial<Record<Group, string>>>({});
  const [layout, setLayout] = useState<'phone' | 'medium' | 'wide'>('phone');
  const [shallow, setShallow] = useState(false);
  const [directory, setDirectory] = useState<Group[]>([]);
  const [transport, setTransport] = useState<HTMLElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const header = useRef<HTMLElement>(null), drawer = useRef<HTMLElement>(null);
  const returnTo = useRef<Group | undefined>(undefined);
  const touch = useRef<{ id: number; y: number } | null>(null);
  const close = useCallback(() => {
    setActive(undefined);
    setExpanded(false);
    wake();
    const previous = opener.current;
    const fallback = stage.current?.querySelector<HTMLButtonElement>('[data-panel="settings"]');
    (previous?.getClientRects().length ? previous : fallback)?.focus({ preventScroll: true });
    opener.current = null;
  }, [stage, wake]);
  const episodePanel = useMemo(() => active === 'episodes' ? props.renderEpisodes?.(close) : null,
    [active, props.renderEpisodes, close]);
  function showDirectory() {
    returnTo.current = active;
    setFromDirectory(false);
    setActive('settings');
  }
  useBackAction('drawer', active ? fromDirectory ? showDirectory : close : undefined);
  const open = (group: Group, trigger?: HTMLElement) => {
    wake();
    if (active === group || (fromDirectory && trigger === opener.current)) return close();
    if (trigger) {
      opener.current = trigger;
      setExpanded(false);
    }
    setFromDirectory(active === 'settings' && !trigger);
    setActive(group);
  };
  usePlayerAction('c', available.includes('tracks') ? () => {
    const direct = stage.current?.querySelector<HTMLElement>('[data-panel=tracks]');
    open('tracks', direct?.getClientRects().length ? direct : stage.current?.querySelector<HTMLElement>('[data-panel=settings]') ?? undefined);
  } : undefined, stage);
  useLayoutEffect(() => {
    const panel = drawer.current!, host = header.current!.parentElement!;
    const locateTransport = () => setTransport(host.querySelector<HTMLElement>('.transport-menus'));
    const mounted = new MutationObserver(locateTransport);
    mounted.observe(host, { childList: true });
    locateTransport();
    const refresh = () => {
      const current = order.filter(key => key === 'cast' ? hasCast : key === 'episodes' ? hasEpisodes : key === 'settings' ||
        Boolean(panel.querySelector('[data-group="' + key + '"]')?.childElementCount));
      setAvailable(old => old.join() === current.join() ? old : current);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    for (const section of panel.querySelectorAll('[data-group]')) observer.observe(section, { childList: true });
    const resize = () => {
      sizePlayer(host, header.current!);
      // The title stops playback. Keep it out of the center tap zone above the transport.
      setShallow(host.clientHeight < 360);
    };
    const size = new ResizeObserver(resize);
    size.observe(host);
    size.observe(header.current!);
    resize();
    return () => {
      observer.disconnect();
      mounted.disconnect();
      size.disconnect();
      host.removeAttribute('data-short-picture');
      host.removeAttribute('data-low-picture');
      host.removeAttribute('data-minimal-picture');
    };
  }, [stage, hasCast, hasEpisodes]);
  useLayoutEffect(() => {
    const bar = transport?.closest('.controls');
    if (!bar) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry!.contentRect.width;
      setLayout(playerLayout(width));
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [transport]);
  // CSS can hide a shortcut when safe insets or rotation leave too little room.
  // Only surface that action in settings while it has no visible button.
  useLayoutEffect(() => {
    const strip = header.current!;
    const refresh = () => {
      const groups = available.filter(item => {
        if (item === 'settings') return false;
        const selector = '[data-panel="' + item + '"]';
        const shortcut = strip.querySelector(selector) ?? transport?.querySelector(selector);
        return !shortcut?.getClientRects().length;
      });
      setDirectory(before => before.join() === groups.join() ? before : groups);
    };
    const observer = new ResizeObserver(refresh);
    observer.observe(strip);
    if (transport) observer.observe(transport);
    refresh();
    return () => observer.disconnect();
  }, [available, layout, transport]);
  // The decoder-specific menus are mounted even while closed. Mirror their
  // confirmed, localized choices without starting a second playback session.
  useLayoutEffect(() => {
    if (active !== 'settings') return;
    const root = drawer.current!;
    const refresh = () => {
      const tracks = [...root.querySelectorAll('[data-group=tracks] .track-group :is(.choice-trigger span[dir], .single-audio-track bdi)')];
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
    const previous = opener.current?.dataset.panel;
    const preferred = previous && host.querySelector<HTMLElement>('[data-panel="' + previous + '"]');
    const fallback = host.querySelector<HTMLElement>('[data-panel=settings]');
    const trigger = preferred && preferred.getClientRects().length ? preferred : fallback;
    if (!trigger) return;
    opener.current = trigger;
    const width = active === 'quality' ? 248 : active === 'settings' || active === 'queue' ? 288 : 328;
    return anchorPanel(node, trigger, { player: host, width, height: expanded ? undefined : 368 });
  }, [active, expanded, stage, transport, available, layout]);
  useLayoutEffect(() => {
    if (!active) return;
    const panel = drawer.current!;
    const section = panel.querySelector<HTMLElement>('[data-group="' + active + '"]')!;
    const restored = returnTo.current && panel.querySelector<HTMLElement>('[data-go="' + returnTo.current + '"]');
    returnTo.current = undefined;
    (restored || panel).focus({ preventScroll: true });
    section.scrollTop = 0;
    const current = section.querySelector<HTMLElement>('[aria-current=true]');
    if (current) section.scrollTop = Math.max(0, current.getBoundingClientRect().top - section.getBoundingClientRect().top - 12);
    if (!available.includes(active)) setActive('settings');
  }, [active, available]);
  useEffect(() => {
    if (!active) return;
    const host = stage.current!;
    // Keep commands on the tool strip usable and consume the first tap on the picture.
    function outside(event: PointerEvent) {
      // Touch hit testing can snap a tap in the narrow outside margin into the menu.
      const target = event.pointerType === 'touch' ? document.elementFromPoint(event.clientX, event.clientY) : event.target;
      if (!(target instanceof Element) || drawer.current?.contains(target) ||
          target.closest('dialog[open]') && !target.closest('dialog[open]')?.contains(host) ||
          target.closest('.player-tools, .transport-menus, .episode-return')) return;
      if (target === host || target.closest('.surface')?.parentElement === host) {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [active, close, stage]);

  function button(group: Group) {
    return <button key={group} className="panel-button" aria-label={labels[group]}
      aria-expanded={fromDirectory && active ? group === 'settings' : group === active} aria-haspopup="dialog"
      aria-controls={id} aria-keyshortcuts={group === 'tracks' ? 'C' : undefined}
      title={labels[group]} data-panel={group} onClick={event => open(group, event.currentTarget)}>
      <Icon name={icons[group]} size={24} /></button>;
  }
  const atBottom = (group: Group) => !!transport && panelAtBottom(layout, group);
  const inStrip = shallow && props.inlineDetail;
  const titleAction = t(active ? 'common:close' : 'player:stop');
  const playbackTitle = transport && <div className="osd-title">
    {props.returnToDetail && exitPlayback
      ? <h1><button type="button" className="episode-return" onClick={active ? close : exitPlayback} title={titleAction} aria-description={titleAction}>
        <HoverTitle as="span">{title}</HoverTitle>
        {props.episode && <HoverTitle>{props.episode}</HoverTitle>}
      </button></h1>
      : <><HoverTitle as="h1">{title}</HoverTitle>{props.episode && <HoverTitle>{props.episode}</HoverTitle>}</>}
  </div>;
  return <StageContext.Provider value={stage}><ClosePanelContext.Provider value={close}>
    {/* Keep the strip identifiable in a newly attached WebView accessibility tree,
        including when the visible title is truncated on a phone. */}
    <header className="player-strip native-header" ref={header} role="group" aria-label={title}>
      {exitImmersive ? <button className="panel-button" aria-label={t('library:musicBack')} title={t('player:exitImmersive')}
        aria-description={t('player:exitImmersive')} onClick={exitImmersive}><Icon name="back" size={24} /></button> : <>
        {exitPlayback && !props.inlineDetail && <button className="panel-button" aria-label={t('player:stop')} title={t('player:stop')}
          aria-keyshortcuts="MediaStop" onClick={exitPlayback}><Icon name="back" size={24} /></button>}
      </>}
      {inStrip && playbackTitle ? playbackTitle : <span className="osd-brand">
        {props.logo && props.logo !== failedLogo && <MediaImage variant="logo" src={props.logo} onError={() => setFailedLogo(props.logo)} />}
      </span>}
      {!transport && <h1 title={title} dir="auto">{title}</h1>}
      {!exitImmersive && props.leading}
      {files}
      <div className="player-tools">
        {available.includes('comments') && button('comments')}
        {props.onSyncPlay && <button className="panel-button" aria-label={labels.room} title={labels.room}
          aria-haspopup="dialog" onClick={props.onSyncPlay}><Icon name="people" size={23} /></button>}
        {available.filter(group => group !== 'comments' && group !== 'effects' && group !== 'chapterList' && !atBottom(group)).map(button)}
      </div>
    </header>
    {transport && !inStrip && createPortal(playbackTitle, transport.closest('.controls')!)}
    {transport && createPortal((['episodes', 'queue', 'quality', 'tracks', 'settings'] as const)
      .filter(group => atBottom(group) && available.includes(group)).map(button), transport)}
    <section className="player-drawer" id={id} ref={drawer} role="dialog" tabIndex={-1} aria-label={labels[active ?? 'settings']}
      data-player-drawer={active ? 'open' : 'closed'} data-menu={active} data-expanded={expanded} inert={!active} aria-hidden={!active}>
      <div className="player-drawer-title" onPointerDown={event => {
        if (event.pointerType === 'mouse' || (event.target as Element).closest('button')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        touch.current = { id: event.pointerId, y: event.clientY };
      }} onPointerCancel={() => { touch.current = null; }} onPointerUp={event => {
        if (touch.current?.id !== event.pointerId || !window.matchMedia('(orientation: portrait)').matches) return;
        const dy = event.clientY - touch.current.y;
        touch.current = null;
        if (dy < -40) setExpanded(true);
        if (dy > 40) { if (expanded) setExpanded(false); else close(); }
      }}>
        {fromDirectory && <button className="panel-button" aria-label={t('player:allControls')}
          title={t('player:allControls')} onClick={showDirectory}><Icon name="back" size={21} /></button>}
        <h2>{labels[active ?? 'settings']}</h2>
        <button className="panel-button resize-panel" aria-label={t(expanded ? 'player:reducePanel' : 'player:expandPanel')}
          onClick={() => setExpanded(!expanded)}><Icon name={expanded ? 'shrink' : 'expand'} size={20} /></button>
      </div>
      {order.map(group => <div data-group={group} key={group} hidden={active !== group}>
        {group === 'settings' && active === 'settings' && directory.length > 0 && <div className="player-directory">{directory.map(item =>
          <button key={item} data-go={item} onClick={() => open(item)}><Icon name={icons[item]} size={20} /><span>{labels[item]}</span>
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
        {group === 'chapterList' && seek && !!chapters?.length && <ChapterList chapters={chapters} time={time}
          jump={seconds => { close(); seek(seconds); }} />}
        {(group !== 'cast' || active === 'cast') && props[group]}
      </div>)}
    </section>
  </ClosePanelContext.Provider></StageContext.Provider>;
}
