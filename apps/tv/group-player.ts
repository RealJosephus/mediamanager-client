import type { GroupPlayback, SyncPlayer } from '@mediamanager/app-state/sync-play';

type Clock = ReturnType<SyncPlayer['state']> & { trackRevision?: number; error?: string };
interface TvSurface {
  setTrackPaused(revision: number, value: boolean): Promise<void>;
  seekTrack(revision: number, seconds: number): Promise<boolean>;
  playbackState(statistics: boolean): Promise<string>;
}

export function observeGroupPlayer(group: GroupPlayback) {
  let bound: { surface: TvSurface; latest: Clock; detach(): void } | undefined;
  function close() {
    bound?.detach();
    bound = undefined;
  }
  return {
    observe(surface: TvSurface, state: Clock) {
      const revision = state.trackRevision;
      if (!group.active || !revision || state.error) return close();
      if (bound?.surface === surface && bound.latest.trackRevision === revision) {
        bound.latest = state;
        group.observe();
        return;
      }
      close();
      // Recreating the native output can replace the decoder without replacing
      // the React view. A command or a clock sample may still be in flight.
      const binding = { surface, latest: state, detach: () => {} };
      bound = binding;
      const command = async (operation: Promise<boolean | void>) => {
        const result = await operation.then(accepted => ({ accepted }), error => ({ error }));
        if (bound !== binding || !group.active) return;
        if ('accepted' in result && result.accepted === false) return close();
        // mpv accepts a seek before decoding the new position. Sample its cache/seeking flags.
        const next: Clock = JSON.parse(await surface.playbackState(false));
        if (bound !== binding || !group.active) return;
        if (next.error) throw Error(next.error);
        if (next.trackRevision !== revision) return close();
        if ('error' in result) throw result.error;
        binding.latest = next;
      };
      binding.detach = group.attach({ state: () => binding.latest,
        play: () => command(surface.setTrackPaused(revision, false)),
        pause: () => command(surface.setTrackPaused(revision, true)),
        seek: seconds => command(surface.seekTrack(revision, seconds)) });
    },
    close,
  };
}
