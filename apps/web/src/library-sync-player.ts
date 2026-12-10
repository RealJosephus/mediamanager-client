import type { GroupPlayback, SyncPlayer } from '@mediamanager/app-state/sync-play';
import type { PresentationTransport } from '@mediamanager/libmedia-custom/playback-presentation';

export function groupTransport(group: GroupPlayback): PresentationTransport {
  return {
    play: () => group.request({ type: 'play' }),
    pause: () => group.request({ type: 'pause' }),
    seek: position => group.request({ type: 'seek', position }),
    nextTrack: () => group.request({ type: 'next', queueId: group.entry.queueId }),
    previousTrack: () => group.request({ type: 'previous', queueId: group.entry.queueId }),
    stop: () => group.request({ type: 'stop' }),
  };
}

export function attachGroupPlayer(group: GroupPlayback, player: SyncPlayer & { video?: HTMLVideoElement }, signal: AbortSignal) {
  const video = player.video;
  let time = NaN, advanced = performance.now();
  const detach = group.attach({
    play: player.play, pause: player.pause, seek: player.seek,
    state() {
      const state = player.state(), now = performance.now();
      if (state.paused || state.time !== time) { advanced = now; time = state.time; }
      // Canvas decoders have no readyState. Sample the advancing presentation clock on that route.
      const buffering = video ? video.seeking || video.readyState < video.HAVE_FUTURE_DATA : state.buffering ?? now - advanced > 1200;
      return { ...state, buffering };
    },
  });
  signal.addEventListener('abort', detach, { once: true });
  for (const event of ['waiting', 'canplay', 'playing', 'seeked']) video?.addEventListener(event, () => group.observe(), { signal });
}
