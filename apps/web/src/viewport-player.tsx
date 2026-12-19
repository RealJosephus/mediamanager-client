import { playbackLevels } from '@mediamanager/app-state/playback-levels';
import { maximumPlaybackRate } from '@mediamanager/host-core/player-osd';
import { installPlayer as attach } from '@mediamanager/host-core/viewport-adapter';
import { useLayoutEffect } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { PlaybackInfo } from './playback-info';
import type { PlaybackStatistics } from './playback-statistics';
import { createRoot } from 'react-dom/client';
import { CorePlayer, OsdPanelButton, playerHeader, useOsdLayout, type CorePlayerProps } from './core-player';
import { OsdIcon } from './osd-icon';
import { trackPointerActivity } from './transport-gestures';

export { awaitItems, choices, displayed, exchangePlayback, list, text } from '@mediamanager/host-core/viewport-adapter';

// Both the native clock and document fallback feed the same CorePlayer.
export function installPlayer(site: Parameters<typeof attach>[0]) {
  attach(site, mountTransport);
}

interface DocumentAdapter {
  info: HTMLElement;
  commentLabel: string;
  commentPanel: 'tracks' | 'comments';
  open(section: 'comments' | 'queue' | 'options'): void;
  placeMenu(): void;
  stage: HTMLElement;
  statistics: { visible: boolean };
  metrics(): Partial<PlaybackStatistics> & { reason?: string } | undefined;
  tr: CorePlayerProps['t'] & ((key: string) => string);
  embedded: NonNullable<CorePlayerProps['embedded']>;
  title(): string;
  seekable(): boolean;
  seek(seconds: number): void;
  wake(): void;
  hide(): void;
  toggle(): void;
  fullscreen(): void;
  fullPlayer(): boolean;
  pending(): boolean;
  pictureInPicture(): void;
  theater: { active(): boolean; set(active: boolean): void };
  stop(): void;
}

function mountTransport(container: HTMLElement, video: HTMLVideoElement, adapter: DocumentAdapter) {
  const root = createRoot(container);
  const releasePointer = trackPointerActivity(container);
  const { tr, theater } = adapter;
  const stage = { current: adapter.stage };
  const digits = new Intl.NumberFormat();
  const metric = (n: number) => digits.format(n);
  const statistics = (): PlaybackStatistics => {
    const native = adapter.metrics();
    if (native?.pipeline) return { ...native, pipeline: native.pipeline };
    const quality = video.getVideoPlaybackQuality?.();
    return { pipeline: tr('webVideo') + ' · HTML5', width: video.videoWidth, height: video.videoHeight,
      frames: quality && quality.totalVideoFrames - quality.droppedVideoFrames, dropped: quality?.droppedVideoFrames,
      fallback: tr(native?.reason ?? 'siteNoStream') };
  };
  const info = createPortal(<PlaybackInfo stage={stage} read={statistics} preference={adapter.statistics}
    label={tr('statistics')} closeLabel={tr('closePanel')} unavailable={tr('stateUnavailable')} metric={metric} rows={stats => [
      [tr('source'), location.hostname], [tr('pipeline'), stats.pipeline],
      [tr('fallbackReason'), stats.fallback], [tr('videoCodec'), stats.videoCodec],
      [tr('hardwareDecoder'), stats.hardwareDecoder], [tr('codec'), stats.audioCodec],
      [tr('dimensions'), stats.width && stats.height ? metric(stats.width) + ' × ' + metric(stats.height) : undefined],
      [tr('renderedFrames'), stats.frames], [tr('droppedFrames'), stats.dropped],
    ]} />, adapter.info);
  const read = () => ({ volume: Math.round(video.volume * 100), muted: video.muted, rate: video.playbackRate });
  const levels = playbackLevels(read(), maximumPlaybackRate, (key, value) => {
    if (key === 'rate') video.playbackRate = value;
    else if (key === 'muted') video.muted = !!value;
    else video.volume = value / 100;
    if (read()[key] !== (key === 'muted' ? !!value : value)) throw Error('Unsupported media setting');
  });

  function DocumentPlayer() {
    const { header, layout, setTransport } = useOsdLayout();
    useLayoutEffect(adapter.placeMenu, [layout]);
    const panel = adapter.commentPanel;
    const actions = {
      [panel]: <OsdPanelButton panel={panel} label={adapter.commentLabel} open={() => adapter.open('comments')} />,
      episodes: <OsdPanelButton panel="episodes" label={tr('queue')} open={() => adapter.open('queue')} />,
      settings: <OsdPanelButton panel="settings" label={tr('options')} open={() => adapter.open('options')} />,
    };
    const time = video.currentTime;
    const seekable = adapter.seekable();
    const pip = document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function' &&
      !video.disablePictureInPicture && video.videoWidth;
    const title = adapter.title();
    let bufferedUntil = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= time && video.buffered.end(i) >= time) bufferedUntil = video.buffered.end(i);
    }
    return <>{info}<CorePlayer t={tr} embedded={adapter.embedded} mediaId="document" levels={levels}
      state={{ time, duration: video.duration, seekable, paused: video.paused, ended: video.ended }}
      actions={actions} layout={layout} menuRef={setTransport}
      header={playerHeader({
        ref: header, label: title || tr('controls'), title: title && <h1 dir="auto">{title}</h1>,
        navigation: (adapter.fullPlayer() || theater.active()) &&
          <button type="button" className="panel-button" aria-label={tr('back')} title={tr('back')}
            onClick={() => adapter.fullPlayer() ? adapter.fullscreen() : theater.set(false)}><OsdIcon name="back" size={24} /></button>,
      })}
      liveLabel={seekable ? undefined : tr('live')} bufferedUntil={bufferedUntil}
      onSeek={adapter.seek} onToggle={adapter.toggle} onFull={adapter.fullscreen} onStop={adapter.stop}
      onPip={pip ? adapter.pictureInPicture : undefined} immersive={adapter.fullPlayer()}
      fullscreenPending={adapter.pending()} wake={adapter.wake} hide={adapter.hide}
      theater={<button className="theater" aria-pressed={theater.active()} type="button"
        aria-label={tr('theater')} title={tr('theater')} onClick={() => theater.set(!theater.active())}>
        <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M2 5h20v14H2ZM4.5 7.5v9h15v-9Z" />
        </svg>
      </button>}
    /></>;
  }
  function render() {
    levels.refresh(read());
    root.render(<DocumentPlayer />);
  }
  flushSync(render);
  return {
    render, remove: () => { releasePointer(); root.unmount(); },
    mute: () => levels.toggleMute(),
  };
}
