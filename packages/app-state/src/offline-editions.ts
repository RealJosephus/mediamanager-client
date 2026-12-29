import { normalizeProviderIds } from '@mediamanager/host-core';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { resolveVideoStep, videoPlan, type VideoClient } from './video.ts';
import type { LibraryMovie } from './library.ts';
import { sameDownloadPlan, sameFile, type DownloadEntry, type DownloadFile, type DownloadItem } from './offline-model.ts';

export type DownloadSelection = DownloadItem & { partCount?: number };
type DownloadRepair = DownloadFile & Pick<DownloadItem, 'slotId' | 'title' | 'edition'> & {
  repair: true; partCount: number; retained: { number: number; revision: string }[];
};
export type DownloadRequest = DownloadSelection | DownloadRepair;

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
    ...movie.type === 'episode' && movie.seriesId && { seriesId: movie.seriesId },
    ...movie.type === 'episode' && movie.seasonId && { seasonId: movie.seasonId },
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
    !!part.sequence && part.sequence === next.sequence && sameFile(part.root, next.root) &&
    Number.isSafeInteger(part.count) && Number.isSafeInteger(part.number) &&
    part.number > 0 && part.count === next.count && next.number === part.number + 1 &&
    next.number <= next.count;
}

// Resolve one selected edition before opening any transfer. The plugin checks
// authorization again on each file request, including a partial-file retry.
export async function planDownloads(client: VideoClient, selection: DownloadRequest, active: () => boolean) {
  if (!active()) throw Error('forbidden');
  if (!selection.partCount && !('repair' in selection)) {
    const { partCount: _, ...file } = selection;
    return [file];
  }
  const { partCount, ...item } = selection;
  if (!partCount || !Number.isSafeInteger(partCount) || partCount < 2) throw Error('parts');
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
  // The last file can be the sole survivor. A next pointer alone cannot
  // tell whether one of its missing predecessors has been replaced.
  const order = files.map(file => [file.itemId, file.versionId, file.mediaSourceId ?? file.versionId]);
  const sequence = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(order))));
  return files.map((file, index): DownloadItem => {
    const next = files[index + 1];
    return { ...file, part: { root: reference(head), sequence, number: index + 1, count: files.length,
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
  // A new plan may have replaced the only remaining file. Check the stored
  // members in both directions before starting any transfer.
  const root = files[0]!.part?.root;
  if (root) for (const { item } of entries) {
    if (item.slotId !== slot || !item.part || !sameFile(item.part.root, root)) continue;
    const expected = files[item.part.number - 1];
    if (!expected || !sameDownloadPlan(item, expected)) throw Error('parts');
  }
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
export async function saveEdition(client: VideoClient, selection: DownloadRequest, active: () => boolean,
  list: () => Promise<DownloadEntry[]>, start: (file: DownloadItem) => Promise<void>) {
  const files = await planDownloads(client, selection, active);
  if (!active()) throw Error('forbidden');
  const entries = files.length > 1 ? await list() : [];
  const missing = files.length > 1 ? missingDownloads(files, entries) : files;
  if ('repair' in selection) {
    if (missing.length === files.length) throw Error('parts');
    const find = savedFiles(selection.slotId, entries);
    for (const { number, revision } of selection.retained) {
      const file = files[number - 1];
      if (!file || find(file)?.revision !== revision) throw Error('download-changed');
    }
  }
  const pending = missing.values();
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

// A retained part carries the edition's original keys, even after its first
// file is removed. Never use the retained part's own stream for that first file.
export function downloadRepairs(entries: DownloadEntry[]): DownloadRepair[] {
  const groups = new Map<string, DownloadEntry[]>();
  for (const entry of entries) {
    const { item } = entry;
    if (!item.part) continue;
    const { root } = item.part;
    const key = JSON.stringify([item.slotId, root.itemId, root.versionId, root.mediaSourceId ?? root.versionId]);
    const members = groups.get(key) ?? [];
    members.push(entry);
    groups.set(key, members);
  }
  const repairs: DownloadRepair[] = [];
  for (const members of groups.values()) {
    members.sort((a, b) => a.item.part!.number - b.item.part!.number);
    const first = members[0]!.item, { count, root } = first.part!;
    if (members.length === count && first.part!.number === 1 && sameFile(first, root) &&
      members.every(({ item }, index) => !index || followsDownload(members[index - 1]!.item, item))) continue;
    const retained = members.map(({ item, revision }) => ({ number: item.part!.number, revision }));
    repairs.push({ ...reference(root), repair: true, slotId: first.slotId, title: first.title, edition: first.edition, partCount: count, retained });
  }
  return repairs;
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
