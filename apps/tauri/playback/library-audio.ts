import type { SourceAudioTrack, SourceExternalAudioFile } from '../../../packages/plugin-sdk/src/index';
import type { PlaybackTracks } from './tracks';

export interface LibraryAudioBinding {
  revision: number;
  index: number;
  format: SourceExternalAudioFile['format'];
}

/** mpv IDs belong to one file load. Server indices belong to the negotiated edition. */
export function nativeLibraryAudio(files: readonly SourceExternalAudioFile[], embedded: readonly number[],
  tracks: readonly SourceAudioTrack[], bind: (request: LibraryAudioBinding) => Promise<string>) {
  const ids = new Map<number, number>();
  let revision = 0;
  function refresh(list: PlaybackTracks) {
    if (revision !== list.revision) { revision = list.revision; ids.clear(); }
    const internal = list.tracks.filter(track => track.kind === 'audio' && track.sourceIndex !== undefined);
    if (internal.length === embedded.length) internal.forEach((track, ordinal) => ids.set(embedded[ordinal]!, track.id));
  }
  return {
    tracks,
    selected(list: PlaybackTracks) {
      refresh(list);
      const id = list.tracks.find(track => track.kind === 'audio' && track.selected)?.id;
      for (const [index, mapped] of ids) if (mapped === id) return index;
    },
    async resolve(index: number, list: PlaybackTracks) {
      refresh(list);
      const file = files.find(entry => entry.tracks.some(track => track.index === index));
      if (!ids.has(index) && file && list.revision) {
        const result: unknown = JSON.parse(await bind({ revision: list.revision, index: file.tracks[0]!.index, format: file.format }));
        if (revision !== list.revision || !Array.isArray(result) || result.length !== file.tracks.length ||
          !result.every(id => Number.isSafeInteger(id) && id > 0) || new Set(result).size !== result.length)
          throw new Error('Library audio track list changed');
        file.tracks.forEach((track, ordinal) => ids.set(track.index, result[ordinal]));
      }
      const id = ids.get(index);
      if (id === undefined) throw new Error('Library audio track unavailable');
      return id;
    },
  };
}
