import { skipSeconds } from '@mediamanager/host-core/player-osd';
import type { useMessages } from '@mediamanager/i18n/react';
import { Fragment, useState, type ReactNode } from 'react';

// Keep this module independent of the DOM, native bridges and the application store.
// The same transport is mounted in isolated site players, the app and native TV.
export const playerPanels = {
  tracks: { icon: 'subtitles', label: 'player:audioAndSubtitles' },
  comments: { icon: 'comments', label: 'danmaku:title' },
  effects: { icon: 'shader', label: 'player:effects' },
  headset: { icon: 'vr-headset', label: 'vr:headsetPlayback' },
  quality: { icon: 'quality', label: 'library:quality' },
  episodes: { icon: 'list-tree', label: 'player:selectEpisode' },
  queue: { icon: 'list-tree', label: 'player:queue' },
  chapterList: { icon: 'list-tree', label: 'player:chapters' },
  settings: { icon: 'settings', label: 'player:playbackSettings' },
  room: { icon: 'people', label: 'library:syncPlay' },
  cast: { icon: 'tv', label: 'library:cast' },
} as const;
export type PlayerPanel = keyof typeof playerPanels;
export const panelOrder = Object.keys(playerPanels) as PlayerPanel[];
export const audioPanels = {
  quality: { icon: 'music', label: 'library:audioQuality' },
  sleep: { icon: 'moon', label: 'library:sleepTimer' },
} as const;

export type TransportState = {
  time: number; duration: number; seekable?: boolean;
  paused: boolean; ended: boolean; pausable?: boolean;
};

export function canTogglePlayback(state: TransportState) {
  return state.pausable !== false || state.paused || state.ended;
}

export function canSeekMedia(state: TransportState) {
  return state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0;
}

export function playAction({ paused, ended }: Pick<TransportState, 'paused' | 'ended'>) {
  return { label: ended ? 'common:replay' : paused ? 'common:play' : 'common:pause',
    icon: paused || ended ? 'play' : 'pause' } as const;
}

export type TransportButton = { label: string; press(): void } & (
  | { kind: 'skip'; seconds: number }
  | { kind: 'toggle'; icon: 'play' | 'pause' }
  | { kind: 'next-episode' | 'next-chapter'; icon: 'next' }
);

type TransportProps = {
  state: TransportState; t: ReturnType<typeof useMessages>; back?: number; forward?: number;
  skip(seconds: number): void; toggle(): void; next?(): void; nextLabel?: string; chapter?(): void;
  children(button: TransportButton): ReactNode;
};

export function TransportButtons({ state, t, back = skipSeconds, forward = skipSeconds, skip, toggle, next, nextLabel, chapter, children }: TransportProps) {
  const seekable = canSeekMedia(state);
  const play = playAction(state);
  function jump(seconds: number) {
    return children({ kind: 'skip', seconds, label: t(seconds < 0 ? 'player:backSeconds' : 'player:forwardSeconds',
      { value: Math.abs(seconds) }), press: () => skip(seconds) });
  }
  return <>
    {seekable && jump(-back)}
    {canTogglePlayback(state) && children({ kind: 'toggle', icon: play.icon, label: t(play.label), press: toggle })}
    {seekable && jump(forward)}
    {next ? children({ kind: 'next-episode', icon: 'next', label: nextLabel ?? t('library:nextEpisode'), press: next })
      : seekable && chapter && children({ kind: 'next-chapter', icon: 'next', label: t('player:nextChapter'), press: chapter })}
  </>;
}

export type OsdLayout = 'wide' | 'medium' | 'phone' | 'opening';
export type OsdActions = Partial<Record<PlayerPanel | 'mask' | 'stop' | 'sleep' | 'filters' | 'rewind', ReactNode>>;

// There is one location for each action. Hosts supply capabilities, never a row of buttons.
function actionKeys(layout: OsdLayout) {
  const opening = layout === 'opening';
  const compact = layout !== 'wide';
  const small = opening || layout === 'phone';
  const top: (keyof OsdActions)[] = ['mask', 'comments', 'room'];
  const bottom: (keyof OsdActions)[] = [];
  if (compact) top.push('tracks');
  top.push('headset');
  (small ? top : bottom).push('episodes', 'queue');
  (opening ? top : bottom).push('chapterList', 'quality');
  if (compact) top.push('settings');
  else bottom.push('tracks', 'settings');
  top.push('cast', 'stop');
  bottom.push('sleep', 'rewind', 'filters', 'effects');
  return { top, bottom };
}

const osdKeys = {
  wide: actionKeys('wide'), medium: actionKeys('medium'), phone: actionKeys('phone'), opening: actionKeys('opening'),
};

function buttons(keys: (keyof OsdActions)[], actions: OsdActions) {
  return keys.map(key => <Fragment key={key}>{actions[key]}</Fragment>);
}

export type OsdHeaderProps = {
  bar(content: ReactNode): ReactNode;
  navigation?: ReactNode;
  artwork?: { src: string; render(src: string, onError: () => void): ReactNode };
  identity(content: ReactNode, position: 'header' | 'timeline'): ReactNode;
  title: ReactNode; subtitle?: ReactNode;
  tools?(content: ReactNode): ReactNode;
};

type Shortcuts = { actions: OsdActions; layout: OsdLayout };

export function OsdMenuButtons({ actions, layout }: Shortcuts) {
  return buttons(osdKeys[layout].bottom, actions);
}

type OsdPlayback = TransportProps & {
  clock: ReactNode; timeline: ReactNode;
  row(kind: 'timeline' | 'transport', content: ReactNode): ReactNode;
  levels?: ReactNode; spacer: ReactNode; rate?: ReactNode; menus?(content: ReactNode): ReactNode;
  lock?: ReactNode; pip?: ReactNode; theater?: ReactNode; fullscreen?: ReactNode;
};

type OsdFrame = Shortcuts & { header: OsdHeaderProps; controls(content: ReactNode): ReactNode };

export function PlayerOsd(props: OsdFrame & OsdPlayback): ReactNode;
export function PlayerOsd(props: OsdFrame & { state?: never }): ReactNode;
export function PlayerOsd(props: OsdFrame & (OsdPlayback | { state?: never })) {
  const { header, actions, layout, controls } = props;
  const [failedLogo, setFailedLogo] = useState<string>();
  const { artwork } = header;
  const logo = artwork && artwork.src !== failedLogo
    ? artwork.render(artwork.src, () => setFailedLogo(artwork.src)) : null;
  const title = header.identity(<>{header.title}{header.subtitle}</>, logo ? 'timeline' : 'header');
  const tools = buttons(osdKeys[layout].top, actions);
  const shortcuts = <OsdMenuButtons actions={actions} layout={layout} />;
  return <>
    {header.bar(<>{header.navigation}{logo ?? title}{header.tools ? header.tools(tools) : tools}</>)}
    {controls(<>
      {logo && title}
      {props.state && <>
        {props.row('timeline', <>{props.clock}{props.timeline}</>)}
        {props.row('transport', <>
          <TransportButtons {...props} />
          {props.levels}
          {props.spacer}
          {props.rate}
          {props.menus ? props.menus(shortcuts) : shortcuts}
          {props.lock}{props.pip}{props.theater}{props.fullscreen}
        </>)}
      </>}
    </>)}
  </>;
}
