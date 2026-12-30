import type { createLibraryHub, LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import { editionFor, recordingVideo, resumeAt, subtitleTrackLabels, type Preselection } from '@mediamanager/app-state/video';
import { preferredTracks, type TrackPreferences } from '@mediamanager/i18n';
import type { DanmakuFingerprint, SourceDisplaySettings } from '@mediamanager/plugin-sdk';

export interface CommentMedia {
  scope: string; fingerprint: DanmakuFingerprint; localUri?: string;
  serverFiles?: LibraryMovie['danmakuSidecars'];
  readSidecar?(signal: AbortSignal, reference?: string): Promise<string>;
}

export type VideoResources = Pick<ReturnType<typeof createLibraryHub>, 'readDanmakuSidecar' | 'subtitleFonts' | 'subtitlePair'>;

// Explicit choices belong to one queue occurrence. Smart subtitles should
// follow the audio requested for that occurrence, even on a remote Play.
export function videoTrackRequest(movie: LibraryMovie, preferences?: TrackPreferences, explicit?: Preselection) {
  const defaults = preferredTracks(editionFor(movie)?.tracks, preferences, explicit?.audio);
  return { audioStreamIndex: explicit?.audio ?? defaults.audio, subtitleStreamIndex: explicit?.subtitle ?? defaults.subtitle,
    subtitleExplicit: explicit?.subtitle !== undefined };
}

// A recording can finish between browsing and playback, or before a manual
// retry. Source indices and decoder offsets belong to the previous edition.
export async function refreshRecording(hub: Pick<ReturnType<typeof createLibraryHub>, 'details'>,
  slotId: string, id: string, previous?: LibraryMovie, settings?: SourceDisplaySettings, preferences?: TrackPreferences,
  signal?: AbortSignal) {
  const video = await recordingVideo(slotId, id, (item, slot) => hub.details(item, undefined, slot, false, undefined, signal));
  if (previous?.growingRecording && video.growingRecording && previous.versionId === video.versionId &&
      previous.versionIdIsPlaceholder === video.versionIdIsPlaceholder) return { video };
  const defaults = preferredTracks(editionFor(video)?.tracks, preferences);
  return { video, selection: { position: resumeAt(video, settings),
    mediaSourceId: video.versionIdIsPlaceholder ? undefined : video.versionId,
    restoreAudio: defaults.audio, restoreSubtitle: defaults.subtitle } };
}

function libraryCommentMedia(hub: VideoResources, movie: LibraryMovie): CommentMedia | undefined {
  const scope = movie.slotId;
  if (!scope) return;
  return { scope, fingerprint: { title: movie.seriesName || movie.title, seasonNumber: movie.seasonNumber,
    episodeNumber: movie.episodeNumber, durationSeconds: movie.duration },
    serverFiles: movie.danmakuSidecars,
    readSidecar: movie.canReadDanmakuSidecar ? (signal, reference) => hub.readDanmakuSidecar(scope, reference ?? movie.id,
      AbortSignal.any([signal, AbortSignal.timeout(20000)])) : undefined };
}

// The guide, library and synchronized player share the same edition rules.
// Only an exact edition can supply seek targets or timeline images.
export function videoContext(hub: VideoResources, movie: LibraryMovie, stream: LibraryStream) {
  const matches = stream.mediaSourceId === movie.versionId;
  const reveal = matches && !movie.spoilerHidden;
  return {
    comments: libraryCommentMedia(hub, movie),
    subtitleFonts: () => hub.subtitleFonts(stream.id),
    subtitleLabels: subtitleTrackLabels(movie, stream),
    playbackSettings: movie.playbackSettings,
    edition: matches ? editionFor(movie) : undefined,
    segments: matches ? movie.segments : undefined,
    hideChapters: !!movie.spoilerHidden,
    chapters: reveal ? movie.chapters : undefined,
    timelinePreview: reveal ? movie.timelinePreview : undefined,
  };
}
