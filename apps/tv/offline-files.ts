import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import type { DownloadFiles } from '@mediamanager/app-state/offline-downloads';

// Keep account files out of both public galleries. No path component is
// derived from a provider's name, title, URL, media ID or file extension.
const slotName = /^s-[A-Za-z0-9_-]{1,128}$/;
function root() {
  return new Directory(Platform.OS === 'android' ? Paths.document : Paths.cache, 'mediamanager-offline');
}
function directory(slotId: string) {
  const name = 's-' + slotId;
  if (!slotName.test(name)) throw Error('forbidden');
  return new Directory(root(), name);
}
function media(slotId: string, fileId: string) {
  if (!/^[a-f0-9]{32}$/.test(fileId)) throw Error('forbidden');
  return new File(directory(slotId), fileId + '.media');
}

const storage = requireOptionalNativeModule<{
  offlineFileSize(slotId: string, fileId: string, trimTo: number): Promise<number>;
}>('TVPlayback');

async function fileSize(slotId: string, fileId: string, trimTo = 0) {
  if (!storage || !Number.isSafeInteger(trimTo) || trimTo < 0) throw Error('request');
  const size = await storage.offlineFileSize(slotId, fileId, trimTo);
  if (size === -1) return null;
  if (!Number.isSafeInteger(size) || size < 0) throw Error('request');
  return size;
}

export const televisionFiles: DownloadFiles<string> = {
  fileSize,
  async slots() {
    const parent = root();
    return parent.exists ? parent.list().filter(file => file instanceof Directory && slotName.test(file.name))
      .map(file => file.name.slice(2)) : [];
  },
  async write(slotId, fileId, _index, offset, bytes) {
    const file = media(slotId, fileId);
    try {
      if (offset === 0) {
        directory(slotId).create({ intermediates: true, idempotent: true });
        file.create({ overwrite: false });
      } else if (await fileSize(slotId, fileId) !== offset) throw Error('missing');
      const handle = file.open(FileMode.ReadWrite);
      try {
        if (handle.size !== offset) throw Error('missing');
        handle.offset = offset;
        await handle.writeBytes(bytes);
        if (handle.size !== offset + bytes.byteLength) throw Error('missing');
      } finally { handle.close(); }
    } catch (reason) {
      if (reason instanceof Error && /ENOSPC|no space left|not enough space|disk (?:is )?full/i.test(reason.message))
        throw Error('space');
      throw reason;
    }
  },
  async open(item, fileId, _count, size) {
    const file = media(item.slotId, fileId);
    if (!size || await fileSize(item.slotId, fileId) !== size) throw Error('missing');
    return file.uri;
  },
  async remove(slotId, fileId) {
    const entry = fileId === undefined ? directory(slotId) : media(slotId, fileId);
    if (entry.exists) entry.delete();
  },
};
