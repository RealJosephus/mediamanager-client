import type { createLibraryHub } from '@mediamanager/app-state/library';

type Hub = ReturnType<typeof createLibraryHub>;
type SignalIndex<Args extends unknown[]> = {
  [K in keyof Args]-?: NonNullable<Args[K]> extends AbortSignal
    ? K extends `${infer N extends number}` ? N : never : never
}[number];

// Both sides of the worker boundary replace the final signal with a request ID.
export const requestSignalAt: Readonly<Record<string, number | undefined>> = {
  presentation: 3, fetchPage: 6, libraryPage: 3, libraryFilters: 3,
  instantMix: 2, playlistDirectory: 3, collectionDirectory: 3, mediaList: 5,
  searchCatalog: 3, receiverPreview: 2, browse: 4, browseSeries: 3, browseMerged: 3,
  prepareLiveChannel: 4, liveChannels: 4, liveChannelTags: 3, livePrograms: 4, liveProgram: 2, liveGuideRange: 1, suggestedPrograms: 3,
  recordings: 2, recordingTimers: 1, activeRecordingTimer: 3, recordingForProgram: 2, programTimer: 3, recordingDefaults: 2,
  browseBooks: 3, browseSlotBooks: 3,
  browseArtists: 3, browseMusicGenres: 3, browseGenreTracks: 4, browseAlbums: 4,
  browseAudiobooks: 3, browseTracks: 4, albumTracks: 2, browsePhotos: 4,
  resolveMergedEntry: 1, resolvePlayableSources: 1,
  details: 5, seriesSeasons: 3, seasonEpisodes: 3, discoveryEpisodes: 3, missingEpisodes: 3, nextUp: 2, videoExtras: 5,
} satisfies { [K in keyof Hub]?: SignalIndex<Parameters<Hub[K]>> };
