import { checkedSubtitlePair, defaultSubtitleLayout, type SubtitlePair } from '../../packages/app-state/src/subtitle-layout.ts';
import type { TrackDelays } from './stream-playback.ts';

type Request = { subtitleStreamIndex?: number; subtitleExplicit?: boolean; mediaSourceId?: string; delays?: TrackDelays };
type Binding = { id: string; mediaSourceId?: string; subtitleIndices: readonly number[] };
type Hub = { subtitlePair(id: string, value?: SubtitlePair | null): Promise<SubtitlePair | undefined> };

/** Re-opened decoders use live session choices first. An edition change invalidates
 * the previous source indices even if the new catalog uses the same numbers. */
export async function openSubtitleChoice(hub: Hub, stream: Binding, request: Request) {
  const changed = request.mediaSourceId !== undefined && request.mediaSourceId !== stream.mediaSourceId;
  let restoreSubtitle = changed ? undefined : request.subtitleStreamIndex;
  let delays = changed ? undefined : request.delays;
  if (!delays && stream.subtitleIndices.length > 1) {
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
  const saveSubtitlePair = async (value: SubtitlePair | null) => {
    const save = () => hub.subtitlePair(stream.id, value);
    writing = writing ? writing.then(save, save) : save();
    await writing;
  };
  return { restoreSubtitle, delays, saveSubtitlePair };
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
