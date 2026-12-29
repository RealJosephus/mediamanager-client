import { acceptsVideoChoices } from '@mediamanager/app-state/video';
import { checkedSubtitlePair, defaultSubtitleLayout, type SubtitlePair } from '../../packages/app-state/src/subtitle-layout.ts';
import type { StreamPlayback, TrackDelays } from './stream-playback.ts';

type Request = { mediaSourceId?: string; audioStreamIndex?: number; subtitleStreamIndex?: number; subtitleExplicit?: boolean;
  delays?: TrackDelays; rendition?: StreamPlayback['restoreRendition'] };
type Binding = { id: string; mediaSourceId?: string; subtitleIndices: readonly number[] };
type Hub = { subtitlePair(id: string, value?: SubtitlePair | null): Promise<SubtitlePair | undefined> };

/** Source indices, subtitle pairs and manifest renditions belong to the negotiated
 * edition, even if another edition reuses all of their IDs. Tuners and stand-alone
 * recordings have no library preference store, but obey the same binding rules. */
export async function openDecoderChoice(hub: Hub | undefined, stream: Binding, request: Request) {
  const changed = !acceptsVideoChoices(request.mediaSourceId, stream.mediaSourceId);
  const restoreAudio = changed ? undefined : request.audioStreamIndex;
  const restoreRendition = changed ? undefined : request.rendition;
  let restoreSubtitle = changed ? undefined : request.subtitleStreamIndex;
  let delays = changed ? undefined : request.delays;
  if (hub && !delays && stream.subtitleIndices.length > 1) {
    const saved = await hub.subtitlePair(stream.id).catch(() => undefined);
    if (saved && (!request.subtitleExplicit || restoreSubtitle === undefined ||
        (restoreSubtitle !== -1 && restoreSubtitle === saved.primary))) {
      restoreSubtitle = saved.primary;
      delays = { audio: request.delays?.audio ?? 0, subtitle: saved.primaryDelay, secondary: saved.secondaryDelay,
        secondaryIndex: saved.secondary, confirmedPrimary: saved.primary, layout: saved.layout };
    }
  }
  if (changed && !delays && request.delays) delays = { audio: request.delays.audio, subtitle: 0 };
  // Keep the last confirmed choice in order when remote presses overlap storage writes.
  let writing: Promise<unknown> | undefined;
  const saveSubtitlePair = hub && (async (value: SubtitlePair | null) => {
    const save = () => hub.subtitlePair(stream.id, value);
    writing = writing ? writing.then(save, save) : save();
    await writing;
  });
  return { restoreAudio, restoreSubtitle, restoreRendition, delays, saveSubtitlePair };
}

/** Ignore decoder defaults and transient rewind captions. Only a user-confirmed
 * secondary selection authorizes subsequent timing and layout changes to persist. */
export function confirmedSubtitleChoice(delays: TrackDelays, primary: number | undefined, secondaryChosen: boolean) {
  if (!secondaryChosen && delays.confirmedPrimary === undefined) return;
  if (delays.secondaryIndex === -1) {
    delete delays.confirmedPrimary;
    return null;
  }
  const choice = checkedSubtitlePair({ primary, secondary: delays.secondaryIndex, primaryDelay: delays.subtitle,
    secondaryDelay: delays.secondary ?? 0, layout: delays.layout ?? defaultSubtitleLayout });
  if (choice) delays.confirmedPrimary = choice.primary;
  return choice;
}
