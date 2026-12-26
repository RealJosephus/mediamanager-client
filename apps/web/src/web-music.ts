import { useMemo } from 'react';
import { musicProfiles } from '@mediamanager/app-state/music-playback';
import type { MusicLibraryApi } from '@mediamanager/app-state/music';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { openLibrarySource } from './library-source';

export function useWebMusic(source: ReturnType<typeof openLibrarySource>, playback?: LibraryPlaybackBackend) {
  const api = useMemo<MusicLibraryApi>(() => ({
    browseArtists: (...args) => source.call('browseArtists', ...args),
    browseMusicGenres: (...args) => source.call('browseMusicGenres', ...args),
    browseGenreTracks: (...args) => source.call('browseGenreTracks', ...args),
    browseAlbums: (...args) => source.call('browseAlbums', ...args),
    browseAudiobooks: (...args) => source.call('browseAudiobooks', ...args),
    browseTracks: (...args) => source.call('browseTracks', ...args),
    albumTracks: (...args) => source.call('albumTracks', ...args),
    instantMix: (...args) => source.call('instantMix', ...args),
    lyrics: (...args) => source.call('lyrics', ...args),
    loadMusicQueue: () => source.call('loadMusicQueue'),
    saveMusicQueue: queue => source.call('saveMusicQueue', queue),
    refreshStream: (...args) => source.call('refreshStream', ...args),
    prepareTrack: (...args) => source.call('prepareTrack', ...args),
    update: (...args) => source.call('update', ...args),
    retainPlaybackStop: source.retainPlaybackStop,
  }), [source]);
  const profiles = useMemo(() => {
    if (playback) return musicProfiles;
    const audio = document.createElement('audio');
    return musicProfiles.filter(profile => !!audio.canPlayType(profile.contentType));
  }, [playback]);
  return { api, profiles };
}
