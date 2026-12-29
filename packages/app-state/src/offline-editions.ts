import { resolveVideoStep, videoPlan, type VideoClient } from './video.ts';
import type { LibraryMovie } from './library.ts';
import { sameDownloadPlan, sameFile, type DownloadEntry, type DownloadFile, type DownloadItem } from './offline-model.ts';

export type DownloadSelection = DownloadItem & { partCount?: number };

export function downloadableEdition(movie: LibraryMovie): DownloadSelection | undefined {
  const version = movie.versions.find(version => version.id === movie.versionId);
  if (!movie.slotId || movie.missing || movie.protectedContent || version?.downloadable !== true) return;
  const container = version.container?.split(',')[0]?.trim().toLowerCase();
  // Persist display and playback metadata only. Catalog details can also contain signed image/preview URLs.
  const settings = movie.playbackSettings;
  return { slotId: movie.slotId, itemId: movie.id, versionId: version.downloadId ?? version.id, title: movie.title, edition: version.name, spoilerHidden: movie.spoilerHidden,
    ...(version.downloadId !== undefined && version.id !== version.downloadId && { mediaSourceId: version.id }),
    ...(version.partCount !== undefined && version.partCount > 1 && { partCount: version.partCount }),
    playbackSettings: settings && { skipBackSeconds: settings.skipBackSeconds, skipForwardSeconds: settings.skipForwardSeconds,
      introSkip: settings.introSkip, outroSkip: settings.outroSkip, previewSkip: settings.previewSkip, recapSkip: settings.recapSkip,
      commercialSkip: settings.commercialSkip, showSubtitlesOnSkipBack: settings.showSubtitlesOnSkipBack },
    extension: container === 'matroska' ? 'mkv' : container && /^[a-z0-9]+$/.test(container) ? container : undefined,
    type: movie.type, duration: version.duration, position: version.position,
    segments: (version.segments ?? movie.segments)?.map(({ kind, start, end, label, inferredEnd }) => ({ kind, start, end, label, inferredEnd })),
    chapters: version.chapters.map(({ start, title }) => ({ start, title })) };
}

function reference({ itemId, versionId, mediaSourceId }: DownloadFile): DownloadFile {
  return { itemId, versionId, ...(mediaSourceId && { mediaSourceId }) };
}

export function followsDownload(previous: DownloadItem, current: DownloadItem) {
  const part = previous.part, next = current.part;
  return !!part?.next && !!next && previous.slotId === current.slotId && sameFile(part.next, current) &&
    sameFile(part.root, next.root) && Number.isSafeInteger(part.count) && Number.isSafeInteger(part.number) &&
    part.number > 0 && part.count === next.count && next.number === part.number + 1 &&
    next.number <= next.count;
}

// Resolve one selected edition before opening any transfer. The plugin checks
// authorization again on each file request, including a partial-file retry.
export async function planDownloads(client: VideoClient, selection: DownloadSelection, active: () => boolean) {
  const { partCount, ...item } = selection;
  if (!partCount) return [item];
  const movie = await client.details(item.itemId, item.mediaSourceId ?? item.versionId, item.slotId);
  const head = downloadableEdition(movie);
  if (!active() || !head || head.slotId !== item.slotId || !sameFile(head, item)) throw Error('forbidden');
  if (head.partCount !== partCount) throw Error('parts');
  const steps = await videoPlan(client, movie, 0, false, false, active);
  if (steps.length !== partCount) throw Error('parts');
  const files: DownloadItem[] = [];
  for (const step of steps) {
    if (!active()) throw Error('forbidden');
    const selected = downloadableEdition(await resolveVideoStep(client, movie, step));
    if (!selected || !active()) throw Error('forbidden');
    const { partCount: nested, ...file } = selected;
    if (step.role === 'part' && nested) throw Error('parts');
    files.push(file);
  }
  return files.map((file, index): DownloadItem => {
    const next = files[index + 1];
    return { ...file, part: { root: reference(head), number: index + 1, count: files.length,
      ...(next && { next: reference(next) }) } };
  });
}

// Never resume a paused file just because another member is missing. A
// changed stack needs an explicit removal before its stored order can change.
export function missingDownloads(files: DownloadItem[], entries: DownloadEntry[]) {
  return files.filter(file => {
    const stored = entries.find(({ item }) => item.slotId === file.slotId && item.itemId === file.itemId &&
      item.versionId === file.versionId)?.item;
    if (!stored) return true;
    if (!sameDownloadPlan(stored, file)) throw Error('parts');
    return false;
  });
}

export function downloadSequence(first: DownloadEntry, entries: DownloadEntry[]) {
  let current = first;
  let attention = first.state !== 'ready' ? first : undefined;
  while (current.item.part?.next) {
    const next = entries.find(row => followsDownload(current.item, row.item));
    if (!next) return { entry: attention ?? current, incomplete: true };
    if (next.state !== 'ready') attention ??= next;
    current = next;
  }
  return { entry: attention ?? first, incomplete: false };
}
