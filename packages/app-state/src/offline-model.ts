import type { SourceVideoDetail } from '@mediamanager/plugin-sdk';

export interface DownloadFile { itemId: string; versionId: string; mediaSourceId?: string }
export interface DownloadKey { slotId: string; itemId: string; versionId: string }
/** Bound at open time. A replacement at the same catalog key is a different file. */
export type OpenedDownload = DownloadItem & { playbackRevision: string };
/** Returned by the store after writing a position against the saved original. */
export interface OfflineProgress {
  revision: number;
  itemId: string;
  mediaSourceId: string;
  type: SourceVideoDetail['type'];
  providerIds?: SourceVideoDetail['providerIds'];
  updatedAt: number;
}
export interface DownloadItem extends DownloadKey {
  /** Watch history uses the playback source, which can differ from the offline file key. */
  mediaSourceId?: string;
  /** References are always resolved within the current slot. */
  part?: { root: DownloadFile; sequence: string; number: number; count: number; next?: DownloadFile };
  title: string;
  edition: string;
  extension?: string;
  type: SourceVideoDetail['type'];
  seriesId?: string;
  seasonId?: string;
  providerIds?: SourceVideoDetail['providerIds'];
  duration: number;
  position: number;
  spoilerHidden?: boolean;
  playbackSettings?: SourceVideoDetail['playbackSettings'];
  chapters: SourceVideoDetail['chapters'];
  segments?: SourceVideoDetail['segments'];
}

export function sameFile(a: DownloadFile, b: DownloadFile) {
  return a.itemId === b.itemId && a.versionId === b.versionId &&
    (a.mediaSourceId ?? a.versionId) === (b.mediaSourceId ?? b.versionId);
}

export function sameDownloadPlan(a: DownloadItem, b: DownloadItem) {
  if (a.slotId !== b.slotId || !sameFile(a, b)) return false;
  const left = a.part, right = b.part;
  if (!left || !right) return !left && !right;
  return left.sequence === right.sequence && left.number === right.number && left.count === right.count && sameFile(left.root, right.root) &&
    (left.next && right.next ? sameFile(left.next, right.next) : !left.next && !right.next);
}

export type DownloadFailure = 'forbidden' | 'space' | 'missing' | 'decoder' | 'response' | 'request';
export interface DownloadEntry {
  item: DownloadItem;
  /** Checked inside the storage lock for every action from a displayed row. */
  revision: string;
  bytes: number;
  total: number | null;
  state: 'downloading' | 'preparing' | 'paused' | 'ready' | 'failed';
  error?: DownloadFailure;
}

export const downloadStatus = {
  downloading: 'library:downloading', preparing: 'library:downloadPreparing', paused: 'library:downloadPaused',
  ready: 'library:downloadReady', failed: 'library:downloadFailed',
} as const satisfies Record<DownloadEntry['state'], string>;

export const downloadFailure = {
  space: 'library:downloadSpace', missing: 'library:downloadMissing', decoder: 'library:downloadDecoder',
  forbidden: 'library:downloadForbidden', response: 'library:downloadResponse', request: 'library:downloadRequest',
} as const satisfies Record<DownloadFailure, string>;

export function transferring(entry: DownloadEntry) {
  return entry.state === 'downloading' || entry.state === 'preparing';
}
