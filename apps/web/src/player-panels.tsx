import { useBackAction } from '@mediamanager/app-state/back-stack';
import type { IconName } from '@mediamanager/design-tokens';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState,
  type ReactNode, type RefObject } from 'react';
import { Icon } from './icon';
import { createPortal } from 'react-dom';
import { anchorPanel } from './anchored-panel';
import { visibleHeight } from './window-appearance';
import './player-panels.css';

type Stage = RefObject<HTMLElement | null>;
const StageContext = createContext<Stage | null>(null);
export const usePanelStage = () => useContext(StageContext);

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
  queue: 'list-tree', settings: 'settings' } satisfies Record<string, IconName>;
type Group = keyof typeof icons;
const order = Object.keys(icons) as Group[];
type Props = Partial<Record<Group, ReactNode>> & {
  title: string; stage: Stage; files?: ReactNode; back?(): void; wake(): void;
  chapters?: readonly PlaybackChapter[]; time: number; seek?(seconds: number): void;
};

function ChapterList({ chapters, time, jump }: {
  chapters: readonly PlaybackChapter[]; time: number; jump(seconds: number): void;
}) {
  const t = useMessages();
  const next = chapters.findIndex(chapter => chapter.start > time);
  const index = (next < 0 ? chapters.length : next) - 1;
  return <section className="panel-chapters"><h3>{t('player:chapters')}</h3>
    {chapters.map((chapter, i) => <button key={i} aria-current={index === i ? 'true' : undefined}
      onClick={() => jump(chapter.start)}><time>{formatPlaybackTime(chapter.start)}</time>
      <bdi>{chapter.title || t('player:numberedChapter', { number: i + 1 })}</bdi></button>)}</section>;
}

/** Panels stay mounted while hidden. Closing a drawer must not tear down the shader,
 * subtitle or comment sessions running on the current video. */
export function PlayerPanels(props: Props) {
  const { stage, title, back, files, wake, chapters, seek, time } = props;
  const t = useMessages();
  const labels = { tracks: t('player:audioAndSubtitles'), comments: t('danmaku:title'), effects: t('player:effects'),
    headset: t('vr:headsetPlayback'), quality: t('library:quality'), queue: t('player:chaptersAndQueue'), settings: t('player:playbackSettings') };
  const id = useId();
  const [active, setActive] = useState<Group>();
  const [expanded, setExpanded] = useState(false);
  const [available, setAvailable] = useState<Group[]>([]);
  const [transport, setTransport] = useState<HTMLElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const header = useRef<HTMLElement>(null), drawer = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const touch = useRef<{ id: number; y: number } | null>(null);
  const close = useCallback(() => {
    setActive(undefined);
    setExpanded(false);
    wake();
    const previous = opener.current;
    const fallback = header.current?.querySelector<HTMLButtonElement>('[data-panel="settings"]');
    (previous?.getClientRects().length ? previous : fallback)?.focus({ preventScroll: true });
    opener.current = null;
  }, [wake]);
  useBackAction('drawer', active ? close : undefined);
  const open = (group: Group, trigger?: HTMLElement) => {
    wake();
    if (active === group) return close();
    if (trigger) opener.current = trigger;
    setActive(group);
  };
  usePlayerAction('c', available.includes('tracks') ? () => {
    const direct = header.current?.querySelector<HTMLElement>('[data-panel=tracks]');
    open('tracks', direct?.getClientRects().length ? direct : header.current?.querySelector<HTMLElement>('[data-panel=settings]') ?? undefined);
  } : undefined, stage);
  useLayoutEffect(() => {
    const panel = drawer.current!, host = header.current!.parentElement!;
    const locateTransport = () => setTransport(host.querySelector<HTMLElement>('.transport-menus'));
    const mounted = new MutationObserver(locateTransport);
    mounted.observe(host, { childList: true });
    locateTransport();
    const refresh = () => {
      const current = order.filter(key => key === 'settings' ||
        Boolean(panel.querySelector('[data-group="' + key + '"]')?.childElementCount));
      setAvailable(old => old.join() === current.join() ? old : current);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    for (const section of panel.querySelectorAll('[data-group]')) observer.observe(section, { childList: true });
    const resize = () => {
      const box = host.getBoundingClientRect();
      header.current!.toggleAttribute('data-compact', box.width < 700);
      host.toggleAttribute('data-short-picture', box.height < 270);
    };
    const size = new ResizeObserver(resize);
    size.observe(host);
    resize();
    return () => {
      observer.disconnect();
      mounted.disconnect();
      size.disconnect();
      host.removeAttribute('data-short-picture');
    };
  }, [stage]);
  useLayoutEffect(() => {
    const node = drawer.current, host = stage.current;
    if (!active || !node || !host) return;
    const preferred = opener.current;
    const trigger = preferred?.getClientRects().length ? preferred : header.current?.querySelector<HTMLElement>('[data-panel=settings]');
    if (!trigger) return;
    const above = !!trigger.closest('.transport-menus');
    const reposition = () => anchorPanel(node, trigger, { above, width: active === 'headset' || active === 'comments' ? 384 : 328,
      boundary: host.getBoundingClientRect().height >= 250 ? host : undefined,
      height: expanded ? undefined : Math.max(180, visibleHeight(window) * .62) });
    let release = reposition();
    const resize = () => { release(); release = reposition(); };
    window.addEventListener('resize', resize);
    return () => { window.removeEventListener('resize', resize); release(); };
  }, [active, expanded, stage, transport, available]);
  useLayoutEffect(() => {
    if (!active) return;
    const panel = drawer.current!;
    const section = panel.querySelector<HTMLElement>('[data-group="' + active + '"]')!;
    closeButton.current?.focus({ preventScroll: true });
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
      const target = event.target;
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

  function button(group: Group) {
    return <button key={group} className="panel-button" aria-label={labels[group]} aria-expanded={group === active} aria-haspopup="dialog"
      aria-controls={id} aria-keyshortcuts={group === 'tracks' ? 'C' : undefined}
      title={labels[group]} data-panel={group} onClick={event => open(group, event.currentTarget)}>
      <Icon name={icons[group]} size={24} /></button>;
  }
  const atBottom = (group: Group) => !!transport && (group === 'queue' || group === 'quality');
  return <StageContext.Provider value={stage}>
    {/* Keep the strip identifiable in a newly attached WebView accessibility tree,
        including when the visible title is truncated on a phone. */}
    <header className="player-strip native-header" ref={header} role="group" aria-labelledby={id + '-title'}>
      {back && <button className="panel-button" aria-label={t('player:backToVideos')} onClick={back}><Icon name="back" size={24} /></button>}
      <h1 id={id + '-title'} title={title} dir="auto">{title}</h1>
      {files}
      <div className="player-tools">{available.filter(group => !atBottom(group)).map(button)}</div>
    </header>
    {transport && createPortal(available.filter(atBottom).map(button), transport)}
    <section className="player-drawer" id={id} ref={drawer} role="dialog" aria-label={labels[active ?? 'settings']}
      data-player-drawer={active ? 'open' : 'closed'} data-expanded={expanded} inert={!active} aria-hidden={!active}>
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
        {active !== 'settings' && <button className="panel-button" aria-label={t('player:allControls')}
          onClick={() => open('settings')}><Icon name="back" size={24} /></button>}
        <h2>{labels[active ?? 'settings']}</h2>
        <button className="panel-button resize-panel" aria-label={t(expanded ? 'player:reducePanel' : 'player:expandPanel')}
          onClick={() => setExpanded(!expanded)}><Icon name={expanded ? 'shrink' : 'expand'} size={20} /></button>
        <button className="panel-button" aria-label={t('player:closePanel')} ref={closeButton} onClick={close}><Icon name="close" size={24} /></button>
      </div>
      {order.map(group => <div data-group={group} key={group} hidden={active !== group}>
        {group === 'settings' && active === 'settings' && <div className="player-directory">{available.map(item => item === 'settings' ? null :
          <button key={item} data-go={item} onClick={() => open(item)}><Icon name={icons[item]} size={24} /><span>{labels[item]}</span></button>)}</div>}
        {group === 'queue' && seek && !!chapters?.length && <ChapterList chapters={chapters} time={time}
          jump={seconds => { close(); seek(seconds); }} />}
        {props[group]}
      </div>)}
    </section>
  </StageContext.Provider>;
}
