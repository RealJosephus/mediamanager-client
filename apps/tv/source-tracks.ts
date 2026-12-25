import type { SourcePreparedStream } from '@mediamanager/plugin-sdk';
import type { PlaybackTracks, TrackKind } from '../tauri/playback/tracks';

/** Source indices survive a stream change. Decoder IDs belong only to the current load. */
export function sourceTracks(list: PlaybackTracks,
  stream: Pick<SourcePreparedStream, 'audioIndices' | 'subtitleIndices' | 'externalSubtitles' | 'playMethod' | 'decoderTracks'>,
  external: ReadonlyMap<number, number>) {
  const attached = new Set(external.values());
  const sidecars = new Set(stream.externalSubtitles.map(entry => entry.index));
  function map(kind: TrackKind, indices: readonly number[]) {
    const available = list.tracks.filter(track => track.kind === kind && (kind === 'audio' || !attached.has(track.id)
      && (!stream.decoderTracks || track.sourceIndex !== undefined)));
    const byIndex = new Map<number, number>();
    for (const [ordinal, track] of available.entries()) {
      // HLS demuxer indices refer to its own segments, not to the edition.
      const index = stream.playMethod === 'DirectPlay' && track.sourceIndex !== undefined && (stream.decoderTracks || indices.includes(track.sourceIndex))
        ? track.sourceIndex : available.length === indices.length ? indices[ordinal] : undefined;
      if (index !== undefined) byIndex.set(index, track.id);
    }
    if (kind === 'subtitle') for (const [index, id] of external) byIndex.set(index, id);
    const current = list.tracks.find(track => track.kind === kind && track.selected);
    const selected = current ? [...byIndex].find(([, id]) => id === current.id)?.[0] : kind === 'subtitle' ? -1 : undefined;
    return { selected, id: (index: number) => index === -1 && kind === 'subtitle' ? 0 : byIndex.get(index) };
  }
  return {
    audio: map('audio', stream.audioIndices),
    subtitle: map('subtitle', stream.subtitleIndices.filter(index => !sidecars.has(index))),
  };
}
