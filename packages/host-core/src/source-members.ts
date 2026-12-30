import type { SourceSession } from '@mediamanager/plugin-sdk';

// Keep the wire contract exhaustive as the SDK grows. Only SDK fields leave the provider heap.
type SessionContract = {
  [K in Exclude<keyof SourceSession, 'dispose'>]-?: NonNullable<SourceSession[K]> extends (...args: never[]) => unknown ? 'method' : 'value';
};
export const sourceMembers = {
  reviewAccess: 'method', refreshPlaybackSettings: 'method',
  discoverySettings: 'value', discoveryCredentialKey: 'value', downloadRangeHeaders: 'value',
  serverId: 'value', serverName: 'value', address: 'value', userId: 'value', username: 'value', playable: 'value',
  playbackAllowed: 'value',
  catalogScope: 'value',
  accountKind: 'value', isApiKeyAdmin: 'value', deliveryModes: 'value', websocketUrl: 'value', realtime: 'value', seriesTimeBasis: 'value',
  playlistDirectory: 'method', mediaList: 'method', reviewPlaylistAddition: 'method', editPlaylist: 'method',
  playlistSettings: 'method', savePlaylistSettings: 'method',
  reviewListDeletion: 'method', deleteMediaList: 'method',
  collectionDirectory: 'method', editCollection: 'method',
  searchCatalog: 'method', recordSearch: 'method', clearSearchHistory: 'method', resolveMediaLink: 'method',
  presentation: 'method', fetchPage: 'method', libraryPage: 'method', libraryFilters: 'method', homeEditor: 'method',
  homeCandidates: 'method',
  editHome: 'method', updatePresentation: 'method', refreshItem: 'method', setPlayed: 'method', hideFromResume: 'method',
  approveDeviceSignIn: 'method', browseMovies: 'method', browseSeries: 'method', matchCatalog: 'method', browseTrending: 'method', catalogDetails: 'method', seriesSeasons: 'method',
  seasonEpisodes: 'method', missingEpisodes: 'method', nextUp: 'method', details: 'method', videoExtras: 'method', prepare: 'method', selectQuality: 'method', refreshStream: 'method', renewMatroskaWindows: 'method',
  subtitleFonts: 'method', sampleTransfer: 'method',
  matroskaProxyBase: 'method',
  listDirectory: 'method', selectVfsVideo: 'method',
  browseArtists: 'method', browseAlbums: 'method', browseTracks: 'method', browseAudiobooks: 'method', albumTracks: 'method',
  instantMix: 'method', browseMusicGenres: 'method', browseGenreTracks: 'method',
  prepareTrack: 'method', prepareNextTrack: 'method', lyrics: 'method', browseBooks: 'method', bookManifest: 'method', downloadSource: 'method', openDownload: 'method',
  reportBookProgress: 'method', photo: 'method', browsePhotos: 'method', readDanmakuSidecar: 'method',
  listChannels: 'method', listChannelTags: 'method', listFavoriteChannels: 'method',
  epgGrid: 'method', guideRange: 'method', listSuggestedPrograms: 'method',
  programDetails: 'method',
  prepareLiveChannel: 'method', beginLiveStreamRead: 'method', liveMedia: 'method',
  recordingDefaults: 'method', scheduleRecording: 'method', listRecordings: 'method', listRecordingTimers: 'method',
  recordingTimer: 'method', recordingForProgram: 'method',
  editRecordingTimer: 'method', cancelRecordingTimer: 'method',
  searchSyncItems: 'method', canCreateSyncGroup: 'method',
  listPlaybackDevices: 'method', sendDeviceCommand: 'method', setPlaybackReceiver: 'method', decodeDeviceCommand: 'method',
  receiverMedia: 'method', receiverPreview: 'method', readDeviceQueue: 'method', editDeviceQueue: 'method',
  profileLockEnabled: 'method', setProfileLock: 'method', verifyProfilePin: 'method',
  listSyncGroups: 'method', getSyncGroup: 'method', createSyncGroup: 'method', joinSyncGroup: 'method',
  leaveSyncGroup: 'method', syncClock: 'method', sendSyncAction: 'method', decodeSyncEvent: 'method',
  loadAccountState: 'method', readAccountImage: 'method', saveAccountState: 'method', performAccountAction: 'method',
  loadAdminState: 'method', loadItemAdminState: 'method', browseAdminDirectory: 'method', readAdminResource: 'method',
  readAdminImage: 'method', previewAdminState: 'method', saveAdminState: 'method',
  performAdminAction: 'method', ingestCrossSourceWatchEvents: 'method', listCrossSourceWatchStates: 'method',
  setFavorite: 'method', update: 'method', signOut: 'method',
} as const satisfies SessionContract;

// AbortSignal cannot cross a worker or JSON bridge. Keep direct signal arguments
// in a single position table checked against the session contract at build time.
type SignalIndex<Args extends unknown[]> = {
  [K in keyof Args]-?: NonNullable<Args[K]> extends AbortSignal
    ? K extends `${infer N extends number}` ? N : never : never
}[number];
type SignalPosition<T> = T extends (...args: infer Args) => unknown ? SignalIndex<Args> : never;
type SignalArguments = {
  [K in keyof SourceSession as SignalPosition<SourceSession[K]> extends never ? never : K]-?: SignalPosition<SourceSession[K]>;
};
export const signalArguments: Readonly<Record<string, number | undefined>> = {
  reviewAccess: 0,
  presentation: 1, fetchPage: 5, libraryPage: 2, libraryFilters: 2,
  instantMix: 1, playlistDirectory: 2, collectionDirectory: 2, mediaList: 4,
  browseMovies: 5, browseSeries: 4, browseTrending: 3, catalogDetails: 3, matchCatalog: 3,
  browseArtists: 2, browseMusicGenres: 2, browseGenreTracks: 3, browseAlbums: 3,
  browseAudiobooks: 2, browseTracks: 3, albumTracks: 1, browsePhotos: 3,
  seriesSeasons: 1, seasonEpisodes: 3, missingEpisodes: 2, nextUp: 1, details: 3, videoExtras: 4,
  listDirectory: 1, selectVfsVideo: 1, sampleTransfer: 1,
  browseBooks: 2, bookManifest: 1, readDanmakuSidecar: 1, reportBookProgress: 2, editPlaylist: 2, editCollection: 2,
  playlistSettings: 2, savePlaylistSettings: 2,
  reviewPlaylistAddition: 2, reviewListDeletion: 2, deleteMediaList: 2,
  editHome: 2, updatePresentation: 2, refreshItem: 3, approveDeviceSignIn: 1, searchCatalog: 2, clearSearchHistory: 2,
  sendDeviceCommand: 3, editDeviceQueue: 4, setPlaybackReceiver: 2, receiverPreview: 1,
  prepareLiveChannel: 3, listChannels: 3, listFavoriteChannels: 3, listChannelTags: 3, epgGrid: 3, guideRange: 0,
  programDetails: 1, listSuggestedPrograms: 3, recordingDefaults: 1, recordingTimer: 3,
  listRecordingTimers: 0, listRecordings: 2, recordingForProgram: 1,
  scheduleRecording: 1, editRecordingTimer: 3, cancelRecordingTimer: 3,
} satisfies SignalArguments;
