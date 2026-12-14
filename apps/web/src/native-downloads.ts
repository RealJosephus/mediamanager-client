import type { DownloadEntry, DownloadItem, DownloadKey } from './offline-media.ts';
import { downloadChannel } from './offline-media.ts';

type DownloadSource = { url: string; headers: Record<string, string> };

export type NativeTransferCommand =
  | { operation: 'available' }
  | { operation: 'list'; slotId: string }
  | { operation: 'start'; key: DownloadKey; item?: DownloadItem; source: DownloadSource }
  | { operation: 'pause' | 'open'; key: DownloadKey }
  | { operation: 'remove'; key: DownloadKey; expected: string }
  | { operation: 'savePosition'; key: DownloadKey; position: number; duration: number; ended: boolean };

export function downloadKey({ slotId, itemId, versionId }: DownloadKey): DownloadKey { return { slotId, itemId, versionId }; }

export async function nativeDownloads(call: <T>(command: NativeTransferCommand) => Promise<T>) {
  if (await call<boolean>({ operation: 'available' }).catch(() => false) !== true) return;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(downloadChannel) : undefined;
  async function change(command: Extract<NativeTransferCommand, { key: DownloadKey }>) {
    await call<void>(command);
    channel?.postMessage({ type: 'change', slotId: command.key.slotId });
  }
  return {
    list: (slotId: string) => call<DownloadEntry[]>({ operation: 'list', slotId }),
    start: (key: DownloadKey, source: DownloadSource, item?: DownloadItem) =>
      change({ operation: 'start', key: downloadKey(key), source, item }),
    pause: (key: DownloadKey) => change({ operation: 'pause', key: downloadKey(key) }),
    remove: (key: DownloadKey, expected: string) => change({ operation: 'remove', key: downloadKey(key), expected }),
    async open(key: DownloadKey) {
      return { item: await call<DownloadItem>({ operation: 'open', key: downloadKey(key) }) };
    },
    savePosition: (key: DownloadKey, position: number, duration: number, ended: boolean) =>
      call<void>({ operation: 'savePosition', key: downloadKey(key), position, duration, ended }),
    close() { channel?.close(); },
  };
}
