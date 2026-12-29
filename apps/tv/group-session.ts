import type { createLibraryHub, LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import { editionFor, playbackFailure, type Preselection } from '@mediamanager/app-state/video';
import { preferredTracks, type TrackPreferences } from '@mediamanager/i18n';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles.ts';
import { canReplaceStream, protectedStream, reportClock, type StreamClock, type StreamPlayback } from './stream-playback.ts';
import { openSubtitleChoice } from './subtitle-choice.ts';
import { videoContext, type VideoResources } from './video-context.ts';

type Hub = VideoResources & Pick<ReturnType<typeof createLibraryHub>, 'prepare' | 'update' | 'refreshStream'>;
type ReadTracks = Parameters<StreamPlayback['observe']>[1];
type Restore = Pick<StreamPlayback, 'position' | 'delays' | 'levels' | 'restoreRendition'> & Preselection & {
  qualityId?: string; mediaSourceId?: string; preferredTier?: LibraryStream['preferredTier'];
};
export type GroupStream = StreamPlayback & ReturnType<typeof videoContext> & { group: GroupPlayback };

/** A quality or server-side audio change keeps the room occurrence, but
 * replaces its playback session. Only the new decoder can announce Ready. */
export function startGroupSession(hub: Hub, movie: LibraryMovie, group: GroupPlayback,
  render: (stream?: GroupStream) => void, preferences?: TrackPreferences) {
  let closed = false, release: (() => Promise<void>) | undefined;
  const active = () => !closed && group.active;
  const fail = (error: unknown) => { if (active()) group.failed(playbackFailure(error)); };
  async function open(restore: Restore, previousGrant?: AbortSignal) {
    const { position, mediaSourceId, audio, subtitle, delays, levels, restoreRendition, preferredTier, qualityId } = restore;
    const stream = await hub.prepare(movie.id, position, ['application/vnd.apple.mpegurl'], true, {
      slotId: movie.slotId, mediaSourceId, qualityId, preferredTier, audioStreamIndex: audio, subtitleStreamIndex: subtitle,
      preferSeparateSubtitles: (delays?.secondaryIndex ?? -1) >= 0 || !!delays?.manifestSecondary || !!delays?.samiSecondary || undefined,
      ...(movie.growingRecording ? { growingRecording: true } : { watchItem: movie }),
      supportsExternalAudio: !movie.protectedContent, directVideoProfiles: nativeDirectVideoProfiles,
    });
    let started = false, switching = false, lastReport = 0;
    let previous: StreamClock | undefined, read: ReadTracks | undefined, selected: Preselection | undefined;
    let reporting = Promise.resolve(), stopping: Promise<void> | undefined;
    const current = () => active() && release === stop && !stopping;
    function report(event: 'start' | 'progress' | 'stop') {
      const state = previous;
      const clock = reportClock(state, position, !movie.growingRecording && !stream.isLive);
      // Capture the track list before the native view is detached, while
      // still serializing the actual reports behind the preceding response.
      const tracks = read?.().catch(() => undefined);
      reporting = reporting.catch(() => {}).then(async () => {
        selected = await tracks ?? selected;
        await hub.update(stream.id, event, clock.position, clock.paused, selected, clock.completed, clock.duration, state?.levels);
      });
      return reporting;
    }
    function stop() { return stopping ??= report('stop'); }
    release = stop;
    if (!active()) return stop();
    const revoked = () => previousGrant?.aborted || stream.accessSignal?.aborted;
    if (revoked()) { await stop(); throw Error('forbidden'); }
    const choice = !movie.growingRecording && !stream.isLive
      ? await openSubtitleChoice(hub, stream, { mediaSourceId, subtitleStreamIndex: subtitle, delays })
      : { restoreSubtitle: subtitle, delays };
    if (!current()) return stop();
    if (revoked()) { await stop(); throw Error('forbidden'); }
    const changeStream: NonNullable<StreamPlayback['switchStream']> = async (change, delays, levels) => {
      const state = previous;
      if (!current() || switching || !state || state.ended) return;
      if (change.qualityId !== undefined && (change.qualityId === stream.selectedQualityId ||
          !stream.qualities.some(row => row.id === change.qualityId))) return;
      if (change.audioIndex !== undefined && (change.audioIndex === stream.audioIndex ||
          !stream.audioTracks.some(row => row.index === change.audioIndex))) return;
      switching = true;
      // This resets the room's decoder binding before any late seek can
      // publish Ready on the retired surface. The room owns play/pause.
      // The room reports an unsuccessful buffering request itself.
      const buffering = group.reopening(state.time, !state.paused).then(() => true, () => false);
      const stopped = stop();
      render(undefined);
      try {
        const [accepted] = await Promise.all([buffering, stopped]);
        if (!active() || !accepted) return;
        if (stream.accessSignal?.aborted) throw Error('forbidden');
        const quality = stream.qualities.find(row => row.id === stream.selectedQualityId);
        await open({
          position: state.time, mediaSourceId: stream.mediaSourceId ?? mediaSourceId,
          preferredTier: stream.preferredTier, qualityId: change.qualityId ?? (quality?.original ? qualityId : quality?.id),
          audio: change.audioIndex ?? selected?.audio ?? stream.audioIndex ?? audio,
          subtitle: selected?.subtitle ?? choice.restoreSubtitle ?? stream.subtitleIndex,
          restoreRendition: change.qualityId === undefined ? state.rendition : undefined,
          delays, levels: levels ?? state.levels,
        }, stream.accessSignal);
      } catch (reason) { fail(reason); }
    };
    render({
      stream: protectedStream(stream, movie.protectedContent), growingRecording: movie.growingRecording,
      group, position, refreshStream: hub.refreshStream, ...videoContext(hub, movie, stream), ...choice,
      restoreAudio: !mediaSourceId || mediaSourceId === stream.mediaSourceId ? audio : undefined, levels, restoreRendition,
      failed(reason) { if (current() && !switching) fail(reason); },
      switchStream: canReplaceStream(stream, !movie.growingRecording, movie.protectedContent) ? changeStream : undefined,
      observe(state, tracks) {
        if (!current() || switching) return;
        const now = Date.now(), changed = state.paused !== previous?.paused || Math.abs(state.time - (previous?.time ?? 0)) > 1
          || state.levels?.volume !== previous?.levels?.volume || state.levels?.muted !== previous?.levels?.muted;
        previous = state;
        read = tracks;
        if (started && !changed && now - lastReport < 10000) return;
        void report(started ? 'progress' : 'start').catch(reason => { if (current()) fail(reason); });
        started = true; lastReport = now;
      },
    });
  }
  void open({ position: group.position, mediaSourceId: movie.versionIdIsPlaceholder ? undefined : movie.versionId,
    ...preferredTracks(editionFor(movie)?.tracks, preferences) }).catch(fail);
  return () => { closed = true; void release?.().catch(() => {}); };
}
