import { normalizeProviderIds } from '@mediamanager/host-core';
import { resolveVideoStep, videoPlan, type VideoClient } from './video.ts';
import type { LibraryMovie } from './library.ts';
import { sameDownloadPlan, sameFile, type DownloadEntry, type DownloadFile, type DownloadItem } from './offline-model.ts';

export type DownloadSelection = DownloadItem & { partCount?: number };

export function downloadableEdition(movie: LibraryMovie): DownloadSelection | undefined {
  const version = movie.versions.find(version => version.id === movie.versionId);
  if (!movie.slotId || movie.missing || movie.growingRecording || movie.protectedContent || version?.downloadable !== true) return;
  const container = version.container?.split(',')[0]?.trim().toLowerCase();
  // Persist display and playback metadata only. Catalog details can also contain signed image/preview URLs.
  const settings = movie.playbackSettings;
  const providerIds = normalizeProviderIds(movie.providerIds);
  return { slotId: movie.slotId, itemId: movie.id, versionId: version.downloadId ?? version.id, title: movie.title, edition: version.name, spoilerHidden: movie.spoilerHidden,
    ...(version.downloadId !== undefined && version.id !== version.downloadId && { mediaSourceId: version.id }),
    ...(version.partCount !== undefined && version.partCount > 1 && { partCount: version.partCount }),
    playbackSettings: settings && { skipBackSeconds: settings.skipBackSeconds, skipForwardSeconds: settings.skipForwardSeconds,
      introSkip: settings.introSkip, outroSkip: settings.outroSkip, previewSkip: settings.previewSkip, recapSkip: settings.recapSkip,
      commercialSkip: settings.commercialSkip, showSubtitlesOnSkipBack: settings.showSubtitlesOnSkipBack },
    extension: container === 'matroska' ? 'mkv' : container && /^[a-z0-9]+$/.test(container) ? container : undefined,
    type: movie.type, duration: version.duration, position: version.position,
    ...(Object.keys(providerIds).length && { providerIds }),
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
  if (!active()) throw Error('forbidden');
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

function savedFiles(slotId: string, entries: DownloadEntry[]) {
  const index = new Map<string, DownloadEntry>();
  const key = (file: DownloadFile) => JSON.stringify([file.itemId, file.versionId]);
  for (const entry of entries) if (entry.item.slotId === slotId) index.set(key(entry.item), entry);
  return (file: DownloadFile) => index.get(key(file));
}

// Never resume a paused file just because another member is missing. A
// changed stack needs an explicit removal before its stored order can change.
export function missingDownloads(files: DownloadItem[], entries: DownloadEntry[]) {
  if (!files.length) return [];
  const slot = files[0]!.slotId;
  const find = savedFiles(slot, entries);
  return files.filter(file => {
    if (file.slotId !== slot) throw Error('forbidden');
    const stored = find(file)?.item;
    if (!stored) return true;
    if (!sameDownloadPlan(stored, file)) throw Error('parts');
    return false;
  });
}

// Keep all starts under the original account grant. Request short-lived
// credentials only when a file can actually begin transferring.
export async function saveEdition(client: VideoClient, selection: DownloadSelection, active: () => boolean,
  list: () => Promise<DownloadEntry[]>, start: (file: DownloadItem) => Promise<void>) {
  const files = await planDownloads(client, selection, active);
  if (!active()) throw Error('forbidden');
  const pending = (files.length > 1 ? missingDownloads(files, await list()) : files).values();
  let stopped = false;
  const transfer = async () => {
    for (const file of pending) {
      if (stopped) return;
      if (!active()) throw Error('forbidden');
      try { await start(file); } catch (reason) { stopped = true; throw reason; }
    }
  };
  await Promise.all([transfer(), transfer()]);
}

export function downloadSequence(first: DownloadEntry, entries: DownloadEntry[]) {
  let current = first;
  let attention = first.state !== 'ready' ? first : undefined;
  const find = first.item.part?.next && savedFiles(first.item.slotId, entries);
  while (current.item.part?.next) {
    const next = find?.(current.item.part.next);
    if (!next || !followsDownload(current.item, next.item)) return { entry: attention ?? current, incomplete: true };
    if (next.state !== 'ready') attention ??= next;
    current = next;
  }
  return { entry: attention ?? first, incomplete: false };
}
