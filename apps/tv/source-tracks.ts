import type { SourceExternalSubtitle, SourcePreparedStream, SourceTrackCommand } from '@mediamanager/plugin-sdk';
import type { ReceiverTracks } from '@mediamanager/app-state/playback-receiver';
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

type ReceiverStream = Parameters<typeof sourceTracks>[1];
type AudioSelection = {
  rows(list: PlaybackTracks): readonly { index: number }[];
  selected(list: PlaybackTracks): number | undefined;
  select(index: number, list: PlaybackTracks): Promise<void>;
};

/** Do not advertise a reduced decoder list as a choice of all source tracks. */
export function receiverTrackOptions(list: PlaybackTracks, stream: ReceiverStream, external: ReadonlyMap<number, number>,
  audio?: AudioSelection): ReceiverTracks {
  const mapped = sourceTracks(list, stream, external);
  const entries = audio ? audio.rows(list).map(row => row.index) :
    stream.playMethod === 'DirectPlay' ? stream.audioIndices.filter(index => mapped.audio.id(index) !== undefined) : [];
  const sidecars = new Set(stream.externalSubtitles.map(track => track.index));
  const subtitle = stream.subtitleIndices.filter(index => sidecars.has(index) || mapped.subtitle.id(index) !== undefined);
  // The protocol advertises support for a whole kind. The controller reads the
  // edition's full list, so every advertised source index must be addressable.
  return {
    audio: stream.audioIndices.every(index => entries.includes(index)) ? [...new Set(entries)] : [],
    subtitle: subtitle.length === stream.subtitleIndices.length ? [...new Set(subtitle)] : [],
  };
}

export async function switchReceiverTrack(command: SourceTrackCommand, options: {
  stream: ReceiverStream; external: ReadonlyMap<number, number>; revision: number; active(): boolean;
  read(): Promise<PlaybackTracks>; audio?: AudioSelection; replacesStream: boolean;
  select(subtitle: boolean, id: number): Promise<void>;
  attach(subtitle: SourceExternalSubtitle): Promise<number>; manualSubtitle(): void;
}) {
  const { stream, external, revision, audio } = options;
  const { index } = command;
  const subtitle = command.type === 'subtitle-track';
  const read = async () => {
    const list = await options.read();
    if (!options.active() || list.revision !== revision) throw new Error('configuration-changed');
    return list;
  };
  const list = await read();
  const available = receiverTrackOptions(list, stream, external, audio);
  if (subtitle ? !available.subtitle.length || index !== -1 && !available.subtitle.includes(index)
    : available.audio.length < 2 || !available.audio.includes(index)) throw new Error('forbidden');
  if (subtitle) options.manualSubtitle();
  const sidecar = subtitle && stream.externalSubtitles.find(track => track.index === index);
  if (sidecar) await options.attach(sidecar);
  else if (!subtitle && audio) {
    await audio.select(index, list);
    // A server-side audio change opens a new playback and reports its own state.
    if (options.replacesStream) return;
  } else {
    const mapping = sourceTracks(list, stream, external);
    const id = (subtitle ? mapping.subtitle : mapping.audio).id(index);
    if (id === undefined) throw new Error('configuration-changed');
    await options.select(subtitle, id);
  }
  const after = await read();
  const mapped = sourceTracks(after, stream, external);
  const selected = subtitle ? mapped.subtitle.selected : audio ? audio.selected(after) : mapped.audio.selected;
  if (selected !== index) throw new Error('track');
}
