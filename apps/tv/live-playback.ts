import { PlaybackRecovery } from '@mediamanager/app-state/playback-recovery';
import { playbackFailure, retryTranscode } from '@mediamanager/app-state/video';
import type { TrackPreferences } from '@mediamanager/i18n';
import type { QualityOption, SourceChannelEntry, SourceDisplaySettings, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles.ts';
import type { createLibraryHub, LibraryMovie } from '@mediamanager/app-state/library';
import { canReplaceStream, playbackChanged, protectedStream, reportClock, streamSample, type StreamPlayback, type StreamClock as PlaybackState } from './stream-playback.ts';
import { openDecoderChoice } from './subtitle-choice.ts';
import { refreshRecording, videoContext, type VideoResources } from './video-context.ts';

type Hub = VideoResources & Pick<ReturnType<typeof createLibraryHub>, 'details' | 'prepare' | 'prepareLiveChannel' | 'update' | 'refreshStream'>
  & Partial<Pick<ReturnType<typeof createLibraryHub>, 'liveMedia'>>;
type NetworkPlayback = StreamPlayback & Partial<ReturnType<typeof videoContext>>;
type Stream = NetworkPlayback['stream'];
type Tracks = Parameters<NetworkPlayback['observe']>[1];
type Restore = Pick<NetworkPlayback, 'levels' | 'delays' | 'restoreAudio' | 'restoreSubtitle' | 'restoreRendition' | 'paused' | 'position'> &
  { quality?: QualityOption; mediaSourceId?: string };
type Session = {
  stream: Stream;
  state?: PlaybackState;
  read?: Tracks;
  selected?: Awaited<ReturnType<Tracks>>;
  started: boolean;
  lastReport: number;
  reports: Promise<void>;
  stopping?: Promise<void>;
  pictureActive?: boolean;
};

export type TelevisionPlayback =
  | { kind: 'opening' }
  | { kind: 'playing'; network: NetworkPlayback; revision: number; movie?: LibraryMovie }
  | { kind: 'failed'; error: ReturnType<typeof playbackFailure> | 'library:recordingError'; retry(): void; transcode?: () => void };

/** A tuner is opened once. A recording uses the ordinary video negotiation
 * path. Only an explicit decoder retry may reuse a playback session. */
export function tuneTelevision(hub: Hub, slotId: string, item: SourceChannelEntry | SourceRecordingEntry,
  render: (view: TelevisionPlayback) => void, ended: () => void, settings?: SourceDisplaySettings, preferences?: TrackPreferences) {
  const recording = 'inProgress' in item ? item : undefined;
  const lifetime = new AbortController();
  let video: LibraryMovie | undefined;
  let onDemand = !!recording && !recording.inProgress;
  const supported = ['application/vnd.apple.mpegurl'];
  let active: Session | undefined, revision = 0, closed = false;
  let releaseAccess: (() => void) | undefined;
  let recovery = new PlaybackRecovery();
  let restore: Restore = { position: onDemand ? Math.max(0, recording!.position - (settings?.resumeRewindSeconds ?? 0)) : 0 };

  function report(session: Session, event: 'start' | 'progress' | 'stop') {
    const { state, stream } = session;
    const { completed, position, paused, duration } = reportClock(state, restore.position, onDemand && !stream.isLive);
    const tracks = session.read?.().catch(() => undefined);
    session.reports = session.reports.catch(() => {}).then(async () => {
      session.selected = await tracks ?? session.selected;
      return hub.update(stream.id, event, position, paused, session.selected, completed, duration, state?.levels);
    });
    return session.reports;
  }
  function stop(session: Session) {
    session.stopping ??= report(session, 'stop');
    return session.stopping;
  }
  // The decoder unmounts while a replacement is opening. Keep the current
  // account grant until the next stream has actually been acquired, including
  // while waiting on a track read, Stopped or a slow quality negotiation.
  function watchAccess(stream: Stream) {
    releaseAccess?.();
    const signal = stream.accessSignal;
    releaseAccess = undefined;
    if (!signal) return;
    if (signal.aborted) return finish();
    signal.addEventListener('abort', finish, { once: true });
    releaseAccess = () => signal.removeEventListener('abort', finish);
  }
  function failed(reason: unknown, stream?: Stream) {
    if (closed) return;
    const generation = ++revision;
    const error = playbackFailure(reason, !recording || !!stream?.isLive);
    const fallback = stream && canReplaceStream(stream, onDemand, video?.protectedContent) ? retryTranscode(stream, error) : undefined;
    const retry = (quality = restore.quality) => {
      if (closed || generation !== revision) return;
      recovery = new PlaybackRecovery();
      restore = { ...restore, quality };
      void open();
    };
    render({ kind: 'failed', error: error === 'library:playError' && recording ? 'library:recordingError' : error,
      retry: () => retry(), transcode: fallback && (() => retry(fallback)) });
  }

  async function open(from?: Stream, localRecovery?: NetworkPlayback['localRecovery']) {
    const generation = ++revision;
    const stale = () => closed || revision !== generation;
    render({ kind: 'opening' });
    try {
      if (recording?.hasVideoDetails && (!video || video.growingRecording)) {
        const detail = await refreshRecording(hub, slotId, recording.id, video, settings, preferences, lifetime.signal);
        if (stale()) return;
        if (detail.selection) restore = { ...detail.selection, levels: restore.levels, paused: restore.paused };
        video = detail.video;
        onDemand = !video.growingRecording;
      }
      if (!localRecovery) {
        const { position, mediaSourceId, quality, restoreAudio, restoreSubtitle } = restore;
        const stream = recording ? await recovery.prepare(from, id => hub.prepare(item.id, position, supported, true, {
          ...(!onDemand && { growingRecording: true }),
          ...(video && onDemand && { watchItem: video }),
          slotId, mediaSourceId, qualityId: quality?.id, preferredTier: from?.preferredTier, recoveryId: id,
          audioStreamIndex: restoreAudio, subtitleStreamIndex: restoreSubtitle,
          preferSeparateSubtitles: (restore.delays?.secondaryIndex ?? -1) >= 0 || !!restore.delays?.manifestSecondary || !!restore.delays?.samiSecondary || undefined,
          supportsExternalAudio: !video?.protectedContent, directVideoProfiles: nativeDirectVideoProfiles,
        }), stale) : await hub.prepareLiveChannel(slotId, item.id, supported, true, lifetime.signal);
        if (stale()) { await hub.update(stream.id, 'stop', position, true); return; }
        if (stream.isLive) restore = { position: 0, levels: restore.levels, delays: restore.delays };
        active = { stream, started: false, lastReport: 0, reports: Promise.resolve() };
        watchAccess(stream);
        if (stale()) return;
        if (!recording) {
          active.reports = hub.update(stream.id, 'opening', 0, true);
          await active.reports;
          if (stale()) return;
        }
      }
      if (!active) throw Error('cancelled');
      const session = active;
      const { stream } = session;
      const replaceable = canReplaceStream(stream, onDemand, video?.protectedContent);
      const choice = await openDecoderChoice(video && onDemand && !stream.isLive ? hub : undefined, stream, {
        mediaSourceId: restore.mediaSourceId, audioStreamIndex: restore.restoreAudio, subtitleStreamIndex: restore.restoreSubtitle,
        delays: restore.delays, rendition: restore.restoreRendition,
      });
      if (stale()) return;
      if (stream.accessSignal?.aborted) throw Error('forbidden');
      let retiring = false;
      const valid = () => !stale() && !retiring && active === session;
      type Switch = Parameters<NonNullable<NetworkPlayback['switchStream']>>[0];
      async function replace(reason: unknown, delays?: NetworkPlayback['delays'], levels?: NetworkPlayback['levels'], change?: Switch) {
        if (!valid()) return;
        const { state } = session;
        if (change && !state) return;
        const quality = stream.qualities.find(row => row.id === (change?.qualityId ?? stream.selectedQualityId));
        if (change?.qualityId !== undefined && (!quality || quality.id === stream.selectedQualityId)) return;
        retiring = true;
        const retry = !change && replaceable ? recovery.next(stream, reason, true) : undefined;
        const tracks = await session.read?.().catch(() => undefined) ?? session.selected;
        if (stale()) return;
        if (tracks) { session.selected = tracks; session.read = async () => tracks; }
        restore = stream.isLive ? { position: 0, levels: levels ?? restore.levels, delays: delays ?? restore.delays } : {
          position: state?.time ?? restore.position, paused: state?.paused ?? restore.paused,
          delays: delays ?? choice.delays, levels: levels ?? restore.levels,
          mediaSourceId: stream.mediaSourceId ?? restore.mediaSourceId,
          restoreAudio: change?.audioIndex ?? tracks?.audio ?? choice.restoreAudio ?? stream.audioIndex,
          restoreSubtitle: tracks?.subtitle ?? choice.restoreSubtitle ?? stream.subtitleIndex,
          restoreRendition: change?.qualityId === undefined ? state?.rendition ?? choice.restoreRendition : undefined,
          quality: change && (change.qualityId !== undefined || !quality?.original) ? quality : restore.quality,
        };
        if (retry?.kind === 'local') return open(stream, retry.mode);
        try { await stop(session); }
        catch (error) { if (!stale()) { active = undefined; failed(change ? error : reason, stream); } return; }
        if (stale()) return;
        active = undefined;
        if (change) recovery = new PlaybackRecovery();
        else if (!retry) { failed(reason, stream); return; }
        await open(change ? undefined : stream);
      }
      render({ kind: 'playing', revision: generation, movie: video, network: {
        stream: protectedStream(stream, video?.protectedContent), growingRecording: !!recording && !onDemand,
        localRecovery, refreshStream: hub.refreshStream, liveMedia: recording ? undefined : hub.liveMedia,
        pictureActive(value) { if (valid()) session.pictureActive = value; },
        position: restore.position, paused: restore.paused, levels: restore.levels,
        ...(video && !stream.isLive && videoContext(hub, video, stream)), ...choice,
        beginSeek: () => recovery.beginSeek(),
        switchStream: replaceable
          ? (change, delays, levels) => replace(undefined, delays, levels, change) : undefined,
        failed: (reason, delays, levels) => { void replace(reason, delays, levels); },
        observe(state, read) {
          if (!valid()) return;
          state = streamSample(state, session.state, restore.position);
          const now = performance.now(), changed = playbackChanged(state, session.state);
          session.state = state;
          session.read = read;
          if (state.pictureClosed) return; // Closing the guide will release this session.
          if (state.ended) {
            retiring = true;
            void stop(session).catch(() => {}).then(() => { if (!stale()) finish(); });
            return;
          }
          recovery.observe(state.time, state.paused || !!state.buffering, now, state.levels?.rate);
          if (session.started && !changed && now - session.lastReport < 10000) return;
          const update = report(session, session.started ? 'progress' : 'start');
          session.started = true;
          session.lastReport = now;
          void update.catch(async reason => {
            if (!valid()) return;
            retiring = true;
            await stop(session).catch(() => {});
            if (!stale()) { active = undefined; failed(reason); }
          });
        },
      } });
    } catch (reason) {
      if (stale()) return;
      const previous = active;
      if (previous) await stop(previous).catch(() => {});
      if (!stale()) { active = undefined; failed(reason, previous?.stream ?? from); }
    }
  }

  void open();
  function close() {
    closed = true;
    lifetime.abort();
    releaseAccess?.();
    releaseAccess = undefined;
    if (active) void stop(active).catch(() => {});
  }
  function finish() {
    if (closed) return;
    close();
    ended();
  }
  return Object.assign(close, {
    background() {
      if (closed || active?.pictureActive && !active.stopping) return;
      finish();
    },
  });
}
