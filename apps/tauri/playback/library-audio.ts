import type { SourceAudioTrack, SourceCompanionAudio, SourceExternalAudioFile } from '../../../packages/plugin-sdk/src/index.ts';
import { audioFileAt, audioFileIndex, decoderAudioRows, mapSourceTracks } from '../../../packages/host-core/src/decoder-tracks.ts';
import type { PlaybackTracks } from './tracks.ts';

export interface LibraryAudioBinding {
  revision: number;
  url: string;
}

/** mpv IDs belong to one file load. An attachment has its own audio order,
 * independent of both container indices and the edition's source indices. */
function audioAttachments(bind: (request: LibraryAudioBinding) => Promise<string>) {
  let revision = 0;
  let embedded = new Set<number>();
  const attached = new Map<number, number[]>();
  const pending = new Map<number, Promise<number[]>>();
  function refresh(list: PlaybackTracks, resolving = false) {
    if (revision !== list.revision) {
      revision = list.revision;
      attached.clear();
      pending.clear();
    }
    const audio = list.tracks.filter(track => track.kind === 'audio');
    const main = audio.filter(track => track.sourceIndex !== undefined);
    embedded = new Set(main.map(track => track.id));
    // A render can still hold the list read before audio-add. Only a
    // fresh list used to resolve a command can prove an attachment is
    // missing. A collision with an embedded track is always conclusive.
    const external = resolving && new Set(audio.map(track => track.id));
    for (const [file, ids] of attached) {
      if (ids.some(id => embedded.has(id) || external && !external.has(id))) attached.delete(file);
    }
    return main;
  }
  async function load(number: number, url: string, generation: number, expected?: number) {
    const result: unknown = JSON.parse(await bind({ revision: generation, url }));
    const occupied = new Set([...embedded, ...[...attached.values()].flat()]);
    if (generation !== revision || !Array.isArray(result) || !result.length || result.length > 65536 ||
      expected !== undefined && result.length !== expected ||
      !result.every(id => Number.isSafeInteger(id) && id > 0 && !occupied.has(id)) || new Set(result).size !== result.length)
      throw Error(expected === undefined ? 'Invalid companion audio tracks' : 'Library audio track list changed');
    attached.set(number, result);
    return result as number[];
  }
  async function resolve(number: number, url: string, ordinal: number, generation: number, expected?: number) {
    if (!generation || generation !== revision) throw Error('No media loaded');
    let ids = attached.get(number);
    if (!ids) {
      const loading = pending.get(number) ?? load(number, url, generation, expected);
      pending.set(number, loading);
      try { ids = await loading; }
      finally { if (pending.get(number) === loading) pending.delete(number); }
    }
    const id = ids[ordinal];
    if (revision !== generation || !id || embedded.has(id)) throw Error('Audio track changed');
    return id;
  }
  return { refresh, attached, resolve };
}

export function nativeLibraryAudio(files: readonly SourceExternalAudioFile[], embedded: readonly number[],
  tracks: readonly SourceAudioTrack[], bind: (request: LibraryAudioBinding) => Promise<string>) {
  const audio = audioAttachments(bind);
  const external = new Map<number, { number: number; ordinal: number }>();
  files.forEach((file, number) => file.tracks.forEach(({ index }, ordinal) => external.set(index, { number, ordinal })));
  function mapping(list: PlaybackTracks, resolving = false) {
    const ids = mapSourceTracks(audio.refresh(list, resolving), embedded, track => track.sourceIndex);
    for (const [number, bound] of audio.attached) {
      files[number]!.tracks.forEach(({ index }, ordinal) => ids.set(index, bound[ordinal]!));
    }
    return ids;
  }
  return {
    rows(list: PlaybackTracks) {
      const ids = mapping(list);
      return tracks.filter(({ index }) => ids.has(index) || external.has(index));
    },
    selected(list: PlaybackTracks) {
      const ids = mapping(list);
      const id = list.tracks.find(track => track.kind === 'audio' && track.selected)?.id;
      for (const [index, mapped] of ids) if (mapped === id) return index;
    },
    async resolve(index: number, list: PlaybackTracks) {
      const id = mapping(list, true).get(index);
      if (list.revision && id !== undefined) return id;
      const target = external.get(index);
      if (!target) throw new Error('Library audio track unavailable');
      const file = files[target.number]!;
      return audio.resolve(target.number, file.url, target.ordinal, list.revision, file.tracks.length);
    },
  };
}

/** mpv opens a companion on demand. Keep its stream order across a URL
 * renewal, but never send an ID from a retired file load to the player. */
export function nativeCompanionAudio(files: readonly SourceCompanionAudio[], bind: (request: LibraryAudioBinding) => Promise<string>) {
  const { refresh: embedded, attached, resolve } = audioAttachments(bind);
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
      const main = embedded(list, true);
      if (!list.revision) throw Error('No media loaded');
      const target = audioFileAt(files, index);
      if (!target) {
        const id = mapSourceTracks(main, undefined, track => track.sourceIndex).get(index);
        if (id === undefined) throw Error('Embedded track not found');
        return id;
      }
      const { number, file, ordinal } = target;
      return resolve(number, file.url, ordinal, list.revision);
    },
  };
}
