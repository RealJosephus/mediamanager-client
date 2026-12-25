import type { SourceAudioTrack, SourceCompanionAudio, SourceExternalAudioFile } from '../../../packages/plugin-sdk/src/index.ts';
import { audioFileAt, audioFileIndex, decoderAudioRows } from '../../../packages/host-core/src/decoder-tracks.ts';
import type { PlaybackTracks } from './tracks.ts';

export interface LibraryAudioBinding {
  revision: number;
  url: string;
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
    rows: (_list: PlaybackTracks) => tracks,
    selected(list: PlaybackTracks) {
      refresh(list);
      const id = list.tracks.find(track => track.kind === 'audio' && track.selected)?.id;
      for (const [index, mapped] of ids) if (mapped === id) return index;
    },
    async resolve(index: number, list: PlaybackTracks) {
      refresh(list);
      const file = files.find(entry => entry.tracks.some(track => track.index === index));
      if (!ids.has(index) && file && list.revision) {
        const result: unknown = JSON.parse(await bind({ revision: list.revision, url: file.url }));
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

/** mpv opens a companion on demand. Keep its stream order across a URL
 * renewal, but never send an ID from a retired file load to the player. */
export function nativeCompanionAudio(files: readonly SourceCompanionAudio[], bind: (request: LibraryAudioBinding) => Promise<string>) {
  let revision = 0;
  const attached = new Map<number, number[]>();
  const pending = new Map<number, Promise<number[]>>();
  function embedded(list: PlaybackTracks) {
    if (revision !== list.revision) {
      revision = list.revision;
      attached.clear(); pending.clear();
    }
    return list.tracks.filter(track => track.kind === 'audio' && track.sourceIndex !== undefined);
  }
  async function load(number: number, url: string, generation: number) {
    const result: unknown = JSON.parse(await bind({ revision: generation, url }));
    if (generation !== revision || !Array.isArray(result) || !result.length || result.length > 65536 ||
      !result.every(id => Number.isSafeInteger(id) && id > 0) || new Set(result).size !== result.length)
      throw Error('Invalid companion audio tracks');
    attached.set(number, result);
    return result as number[];
  }
  return {
    rows(list: PlaybackTracks) {
      const main = embedded(list).map(track => ({ ...track, index: track.sourceIndex }));
      const labels = new Map(list.tracks.filter(track => track.kind === 'audio').map(track => [track.id, track]));
      return decoderAudioRows(files, main, number => attached.get(number)?.map(id => labels.get(id) ?? {}));
    },
    selected(list: PlaybackTracks) {
      embedded(list);
      const active = list.tracks.find(track => track.kind === 'audio' && track.selected);
      if (!active || active.sourceIndex !== undefined) return active?.sourceIndex;
      for (const [file, ids] of attached) {
        const ordinal = ids.indexOf(active.id);
        if (ordinal !== -1) return audioFileIndex(file, ordinal);
      }
    },
    async resolve(index: number, list: PlaybackTracks) {
      const main = embedded(list);
      if (!revision) throw Error('No media loaded');
      const target = audioFileAt(files, index);
      if (!target) {
        const track = main.find(entry => entry.sourceIndex === index);
        if (!track) throw Error('Embedded track not found');
        return track.id;
      }
      const { number, file, ordinal } = target;
      let ids = attached.get(number);
      if (!ids) {
        const loading = pending.get(number) ?? load(number, file.url, list.revision);
        pending.set(number, loading);
        try { ids = await loading; }
        finally { if (pending.get(number) === loading) pending.delete(number); }
      }
      const id = ids[ordinal];
      if (revision !== list.revision || !id) throw Error('Audio track changed');
      return id;
    },
  };
}
