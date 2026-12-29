import type { SourceMediaRangeHeaders } from '@mediamanager/plugin-sdk';
import type { OfflineProgress } from '@mediamanager/app-state/offline-model';
import type { DownloadEntry, DownloadItem, DownloadKey, OpenedDownload } from './offline-media.ts';
import { downloadChannel } from './offline-media.ts';

type DownloadSource = { url: string; headers: Record<string, string>; rangeHeaders?: SourceMediaRangeHeaders };

export type NativeTransferCommand =
  | { operation: 'available' }
  | { operation: 'list'; slotId: string }
  | { operation: 'resumeSource'; key: DownloadKey; expected: string }
  | { operation: 'pauseAccount'; slotId: string }
  | { operation: 'start'; key: DownloadKey; intent: DownloadItem | string; source: DownloadSource }
  | { operation: 'wait'; owner: string }
  | { operation: 'open'; key: DownloadKey; expected?: string }
  | { operation: 'pause'; key: DownloadKey; expected: string }
  | { operation: 'remove'; key: DownloadKey; expected: string }
  | { operation: 'savePosition'; key: DownloadKey; expected: string; position: number; duration: number; ended: boolean };

export function downloadKey({ slotId, itemId, versionId }: DownloadKey): DownloadKey { return { slotId, itemId, versionId }; }

export async function nativeDownloads(call: <T>(command: NativeTransferCommand) => Promise<T>) {
  if (await call<boolean>({ operation: 'available' }).catch(() => false) !== true) return;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(downloadChannel) : undefined;
  const starting = new Map<Promise<string | null>, string>();
  async function change<T = void>(command: Extract<NativeTransferCommand, { key: DownloadKey }>) {
    const result = await call<T>(command);
    channel?.postMessage({ type: 'change', slotId: command.key.slotId });
    return result;
  }
  return {
    list: (slotId: string) => call<DownloadEntry[]>({ operation: 'list', slotId }),
    resumeSource: (key: DownloadKey, expected: string) => call<string>({ operation: 'resumeSource', key: downloadKey(key), expected }),
    async start(key: DownloadKey, source: DownloadSource, intent: DownloadItem | string) {
      const pending = change<string | null>({ operation: 'start', key: downloadKey(key), source, intent });
      starting.set(pending, key.slotId);
      const owner = await pending.finally(() => starting.delete(pending));
      // Only a batch needs backpressure. Account withdrawal can interrupt
      // the task as soon as the claim above is acknowledged.
      if (typeof intent !== 'string' && intent.part && owner) await call<void>({ operation: 'wait', owner });
    },
    async pauseAccount(slotId: string) {
      // Native start acknowledges ownership, not transfer completion.
      await Promise.allSettled([...starting].filter(([, id]) => id === slotId).map(([pending]) => pending));
      await call<void>({ operation: 'pauseAccount', slotId });
      channel?.postMessage({ type: 'change', slotId });
    },
    pause: (key: DownloadKey, expected: string) => change({ operation: 'pause', key: downloadKey(key), expected }),
    remove: (key: DownloadKey, expected: string) => change({ operation: 'remove', key: downloadKey(key), expected }),
    async open(key: DownloadKey, expected?: string) {
      return { item: await call<OpenedDownload>({ operation: 'open', key: downloadKey(key), expected }) };
    },
    async savePosition(key: OpenedDownload, position: number, duration: number, ended: boolean) {
      return await call<OfflineProgress | null>({ operation: 'savePosition', key: downloadKey(key), expected: key.playbackRevision,
        position, duration, ended }) ?? undefined;
    },
    close() { channel?.close(); },
  };
}
