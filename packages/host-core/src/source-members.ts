import type { SourceSession } from '@mediamanager/plugin-sdk';

// Keep the wire contract exhaustive as the SDK grows. Only SDK fields leave the provider heap.
type SessionContract = {
  [K in Exclude<keyof SourceSession, 'dispose'>]-?: NonNullable<SourceSession[K]> extends (...args: never[]) => unknown ? 'method' : 'value';
};
export const sourceMembers = {
  discoverySettings: 'value', discoveryCredentialKey: 'value',
  serverId: 'value', serverName: 'value', address: 'value', userId: 'value', username: 'value', playable: 'value',
  accountKind: 'value', isApiKeyAdmin: 'value', deliveryModes: 'value', websocketUrl: 'value', realtime: 'value', seriesTimeBasis: 'value',
  playlistDirectory: 'method', mediaList: 'method', editPlaylist: 'method',
  collectionDirectory: 'method', editCollection: 'method',
  searchCatalog: 'method', recordSearch: 'method',
  presentation: 'method', fetchPage: 'method', libraryPage: 'method', homeEditor: 'method',
  editHome: 'method', updatePresentation: 'method', refreshItem: 'method', setPlayed: 'method', hideFromResume: 'method',
  approveDeviceSignIn: 'method', browseMovies: 'method', browseSeries: 'method', browseTrending: 'method', catalogDetails: 'method', seriesSeasons: 'method',
  seasonEpisodes: 'method', nextUp: 'method', details: 'method', videoExtras: 'method', prepare: 'method', selectQuality: 'method', refreshStream: 'method', renewMatroskaWindows: 'method',
  matroskaProxyBase: 'method',
  listDirectory: 'method', browseArtists: 'method', browseAlbums: 'method', browseTracks: 'method', browseAudiobooks: 'method', albumTracks: 'method',
  prepareTrack: 'method', prepareNextTrack: 'method', lyrics: 'method', browseBooks: 'method', bookManifest: 'method', downloadSource: 'method', openDownload: 'method',
  reportBookProgress: 'method', photo: 'method', browsePhotos: 'method', readDanmakuSidecar: 'method',
  listChannels: 'method', epgGrid: 'method', prepareLiveChannel: 'method', beginLiveStreamRead: 'method',
  recordingDefaults: 'method', scheduleRecording: 'method', listRecordings: 'method', listRecordingTimers: 'method',
  editRecordingTimer: 'method', cancelRecordingTimer: 'method',
  searchSyncItems: 'method', canCreateSyncGroup: 'method',
  listPlaybackDevices: 'method', sendDeviceCommand: 'method', setPlaybackReceiver: 'method', decodeDeviceCommand: 'method',
  profileLockEnabled: 'method', setProfileLock: 'method', verifyProfilePin: 'method',
  listSyncGroups: 'method', getSyncGroup: 'method', createSyncGroup: 'method', joinSyncGroup: 'method',
  leaveSyncGroup: 'method', syncClock: 'method', sendSyncAction: 'method', decodeSyncEvent: 'method',
  loadAdminState: 'method', browseAdminDirectory: 'method', readAdminResource: 'method', saveAdminState: 'method',
  performAdminAction: 'method', ingestCrossSourceWatchEvents: 'method', listCrossSourceWatchStates: 'method',
  setFavorite: 'method', update: 'method', signOut: 'method',
} as const satisfies SessionContract;
