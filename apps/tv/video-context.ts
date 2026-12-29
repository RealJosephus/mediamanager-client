import type { createLibraryHub, LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import { editionFor, subtitleTrackLabels } from '@mediamanager/app-state/video';
import type { DanmakuFingerprint } from '@mediamanager/plugin-sdk';

export interface CommentMedia {
  scope: string; fingerprint: DanmakuFingerprint; localUri?: string;
  serverFiles?: LibraryMovie['danmakuSidecars'];
  readSidecar?(signal: AbortSignal, reference?: string): Promise<string>;
}

export type VideoResources = Pick<ReturnType<typeof createLibraryHub>, 'readDanmakuSidecar' | 'subtitleFonts' | 'subtitlePair'>;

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
