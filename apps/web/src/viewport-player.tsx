import { playbackLevels } from '@mediamanager/app-state/playback-levels';
import { maximumPlaybackRate, rateLabel } from '@mediamanager/host-core/player-osd';
import { installPlayer as attach } from '@mediamanager/host-core/viewport-adapter';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { CorePlayer, type CorePlayerProps } from './core-player';

export { awaitItems, choices, displayed, list, text } from '@mediamanager/host-core/viewport-adapter';

// This is the only public entry for a site's document adapter. The media
// element stays in place, preserving the site's session and streaming logic.
export function installPlayer(site: Parameters<typeof attach>[0]) {
  attach(site, mountTransport);
}

interface DocumentAdapter {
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
  speed(): void;
  stop(): void;
}

function mountTransport(container: HTMLElement, video: HTMLVideoElement, adapter: DocumentAdapter) {
  const root = createRoot(container);
  const { tr, theater } = adapter;
  const read = () => ({ volume: Math.round(video.volume * 100), muted: video.muted, rate: video.playbackRate });
  const levels = playbackLevels(read(), maximumPlaybackRate, (key, value) => {
    if (key === 'rate') video.playbackRate = value;
    else if (key === 'muted') video.muted = !!value;
    else video.volume = value / 100;
    if (read()[key] !== (key === 'muted' ? !!value : value)) throw Error('Unsupported media setting');
  });

  function render() {
    levels.refresh(read());
    const time = video.currentTime;
    const seekable = adapter.seekable();
    const pip = document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function' &&
      !video.disablePictureInPicture && video.videoWidth;
    const title = adapter.title();
    let bufferedUntil = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= time && video.buffered.end(i) >= time) bufferedUntil = video.buffered.end(i);
    }
    root.render(<CorePlayer t={tr} embedded={adapter.embedded} mediaId="document" levels={levels}
      state={{ time, duration: video.duration, seekable, paused: video.paused, ended: video.ended }}
      title={title && <div className="osd-title"><h1 dir="auto">{title}</h1></div>}
      liveLabel={tr('live')} bufferedUntil={bufferedUntil}
      onSeek={adapter.seek} onToggle={adapter.toggle} onFull={adapter.fullscreen} onStop={adapter.stop}
      onPip={pip ? adapter.pictureInPicture : undefined} immersive={adapter.fullPlayer()}
      fullscreenPending={adapter.pending()} wake={adapter.wake} hide={adapter.hide}
      rateControl={seekable && <button className="choice-trigger" aria-haspopup="dialog" type="button"
        aria-label={tr('speed')} title={tr('speed')} onClick={adapter.speed}>{rateLabel(video.playbackRate)}</button>}
      theater={<button className="theater" aria-pressed={theater.active()} type="button"
        aria-label={tr('theater')} title={tr('theater')} onClick={() => theater.set(!theater.active())}>
        <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
          <path d="M2 5h20v14H2ZM4.5 7.5v9h15v-9Z" />
        </svg>
      </button>}
    />);
  }
  flushSync(render);
  return {
    render, remove: () => root.unmount(),
    rate: (rate: number) => levels.update({ rate }),
    mute: () => levels.toggleMute(),
  };
}
