import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import type { PlaybackState } from './VideoPlayer';

interface TvSurface {
  setPaused(value: boolean): Promise<void>;
  seek(seconds: number): Promise<void>;
  playbackState(statistics: boolean): Promise<string>;
}

export function observeGroupPlayer(group: GroupPlayback) {
  let latest: PlaybackState, detach: (() => void) | undefined;
  return {
    observe(surface: TvSurface, state: PlaybackState) {
      latest = state;
      if (!detach && state.trackRevision) {
        // mpv accepts a seek before decoding the new position. Sample its cache/seeking flags.
        const command = async (operation: Promise<void>) => {
          await operation;
          if (group.active) latest = JSON.parse(await surface.playbackState(false));
        };
        detach = group.attach({ state: () => latest,
          play: () => command(surface.setPaused(false)), pause: () => command(surface.setPaused(true)),
          seek: seconds => command(surface.seek(seconds)) });
      } else group.observe();
    },
    close() { detach?.(); detach = undefined; },
  };
}
