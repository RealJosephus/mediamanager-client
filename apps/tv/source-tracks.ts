import type { SourceExternalSubtitle, SourcePreparedStream, SourceTrackCommand } from '@mediamanager/plugin-sdk';
import type { ReceiverTracks } from '@mediamanager/app-state/playback-receiver';
import type { PlaybackTracks, TrackKind } from '../tauri/playback/tracks';
import { mapSourceTracks } from '../../packages/host-core/src/decoder-tracks.ts';

function selection(list: PlaybackTracks, kind: TrackKind, byIndex: ReadonlyMap<number, number>) {
  const current = list.tracks.find(track => track.kind === kind && track.selected);
  const second = kind === 'subtitle' && list.tracks.find(track => track.kind === kind && track.selectedSecondary);
  const selected = current ? [...byIndex].find(([, id]) => id === current.id)?.[0] : kind === 'subtitle' ? -1 : undefined;
  const secondary = second ? [...byIndex].find(([, id]) => id === second.id)?.[0] : kind === 'subtitle' ? -1 : undefined;
  return { selected, secondary, id: (index: number) => index === -1 && kind === 'subtitle' ? 0 : byIndex.get(index) };
}

/** Rebind a local file by its embedded stream index. An mpv ID can point to
 * another track after rebuilding the display surface. */
export function deviceTrack(list: PlaybackTracks, kind: TrackKind) {
  return selection(list, kind, mapSourceTracks(list.tracks.filter(track => track.kind === kind),
    undefined, track => track.sourceIndex));
}

/** Source indices survive a stream change. Decoder IDs belong only to the current load. */
export function sourceTracks(list: PlaybackTracks,
  stream: Pick<SourcePreparedStream, 'audioIndices' | 'subtitleIndices' | 'externalSubtitles' | 'playMethod' | 'decoderTracks'>
    & Partial<Pick<SourcePreparedStream, 'isHls'>>,
  external: ReadonlyMap<number, number>) {
  const attached = new Set(external.values());
  const sidecars = new Set(stream.externalSubtitles.map(entry => entry.index));
  function map(kind: TrackKind, indices: readonly number[]) {
    const available = list.tracks.filter(track => track.kind === kind && (kind === 'audio' || !track.sami && !attached.has(track.id)
      && (!stream.decoderTracks || track.sourceIndex !== undefined)));
    // Segment indices belong to the outgoing stream.
    const byIndex = mapSourceTracks(available, stream.decoderTracks ? undefined : indices,
      track => stream.playMethod === 'DirectPlay' && !stream.isHls ? track.sourceIndex : undefined);
    if (kind === 'subtitle') for (const [index, id] of external) {
      if (sidecars.has(index) && list.tracks.some(track => track.kind === kind && track.id === id)) byIndex.set(index, id);
    }
    return selection(list, kind, byIndex);
  }
  return {
    audio: map('audio', stream.audioIndices),
    subtitle: map('subtitle', stream.subtitleIndices.filter(index => !sidecars.has(index))),
  };
}

type ReceiverStream = Parameters<typeof sourceTracks>[1];
type Selection = { audio?: number; subtitle?: number };

// Reports, quality changes, lease renewal and PiP closure can all read the
// same decoder concurrently. A detached view may only supply its last confirmed
// source indices. Never resolve a late list through the next view's attachments.
export function trackReports(revision?: number) {
  let selected: Selection | undefined;
  let issued = 0, accepted = 0, changes = 0;
  return {
    revision,
    get changes() { return changes; },
    get selected() { return selected; },
    confirm(kind: TrackKind, index: number | undefined) {
      selected = { ...selected, [kind]: index };
      changes++;
    },
    async read(active: () => boolean, load: () => Promise<PlaybackTracks>, map: (list: PlaybackTracks) => Selection) {
      const request = ++issued, before = changes;
      const list = active() ? await load().catch(() => undefined) : undefined;
      if (list && list.revision === revision && active() && before === changes && request > accepted) {
        selected = map(list);
        accepted = request;
      }
      if (!selected) throw Error('configuration-changed');
      return selected;
    },
  };
}

type AudioSelection = {
  rows(list: PlaybackTracks): readonly { index: number }[];
  selected(list: PlaybackTracks): number | undefined;
  select(index: number, list: PlaybackTracks): Promise<void>;
};

// mpv acknowledges the command before its audio output necessarily switches.
// Wait only for this load, and never retry a manual choice or a server write.
async function pollAudio(revision: number, active: () => boolean, read: () => Promise<PlaybackTracks>,
  selected: (list: PlaybackTracks) => boolean) {
  for (const delay of [0, 16, 32, 64, 128]) {
    if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
    if (!active()) return;
    const list = await read();
    if (!active()) return;
    if (list.revision !== revision) throw new Error('configuration-changed');
    if (selected(list)) return list;
  }
}

export async function confirmedAudio(revision: number, active: () => boolean, read: () => Promise<PlaybackTracks>,
  selected: (list: PlaybackTracks) => boolean) {
  const list = await pollAudio(revision, active, read, selected);
  if (!list) throw new Error(active() ? 'track-unavailable' : 'configuration-changed');
  return list;
}

// Adding a subtitle to a paused movie restarts the decoder at its previous
// picture. Resolve audio against the resulting list, after that restart, and
// verify the source selection before publishing the replacement decoder.
export async function restoreLibraryAudio(index: number, revision: number, audio: {
  selected(list: PlaybackTracks): number | undefined; resolve(index: number, list: PlaybackTracks): Promise<number>;
}, active: () => boolean, read: () => Promise<PlaybackTracks>, select: (id: number) => Promise<void>) {
  if (!active()) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const list = await read();
    if (!active()) return;
    if (list.revision !== revision) throw new Error('configuration-changed');
    if (audio.selected(list) === index) return;
    const id = await audio.resolve(index, list);
    if (!active()) return;
    await select(id);
    // A snapshot taken before mpv publishes the attachment must not remove
    // the newly bound IDs from the source mapping.
    const match = await pollAudio(revision, active, read, next =>
      next.tracks.some(track => track.kind === 'audio' && track.id === id && track.selected)
      && audio.selected(next) === index);
    if (!active() || match) return;
  }
  throw new Error('track-unavailable');
}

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
  if (!subtitle) return confirmedAudio(revision, options.active, read, after =>
    (audio ? audio.selected(after) : sourceTracks(after, stream, external).audio.selected) === index);
  const after = await read();
  if (sourceTracks(after, stream, external).subtitle.selected !== index) throw new Error('track');
  return after;
}
