export interface OfflineFiles {
  slots(): Promise<string[]>;
  write(slotId: string, fileId: string, index: number, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  parts(slotId: string, fileId: string, count: number, bytes: number): Promise<File[]>;
  verify?(slotId: string, fileId: string, count: number, bytes: number, current: () => boolean): Promise<void>;
  remove(slotId: string, fileId?: string): Promise<void>;
}

// TypeScript's DOM library exposes this dedicated-worker-only API in lib.webworker.
interface WorkerFile extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<{
    truncate(size: number): void;
    write(data: Uint8Array<ArrayBuffer>, options: { at: number }): number;
    flush(): void;
    close(): void;
  }>;
}

/** Some WebKit backends expose the worker API and open the directory, but reject synchronous files. */
export async function supportsSyncFiles(root: FileSystemDirectoryHandle) {
  const name = '.mm-probe-' + crypto.randomUUID();
  const file = await root.getFileHandle(name, { create: true }) as WorkerFile;
  try {
    const handle = await file.createSyncAccessHandle();
    handle.close();
    return true;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotSupportedError') return false;
    throw error;
  } finally { await root.removeEntry(name); }
}

export function opfsMediaFiles(root: FileSystemDirectoryHandle): OfflineFiles {
  async function slotDirectory(slotId: string, create: boolean) {
    // Both directory levels use host-issued IDs. Remote titles and IDs never become paths.
    if (!/^[\w-]+$/.test(slotId)) throw new Error('response');
    const media = await root.getDirectoryHandle('offline-media', { create });
    return media.getDirectoryHandle(slotId, { create });
  }
  async function directory(slotId: string, fileId: string, create: boolean) {
    if (!/^[\w-]+$/.test(fileId)) throw new Error('response');
    return (await slotDirectory(slotId, create)).getDirectoryHandle(fileId, { create });
  }
  async function inspect(slotId: string, fileId: string, count: number, bytes: number, current: () => boolean, parts?: File[]) {
    let size = 0;
    try {
      const dir = await directory(slotId, fileId, false);
      for (let first = 0; first < count; first += 8) {
        if (!current()) return;
        const batch = await Promise.all(Array.from({ length: Math.min(8, count - first) }, async (_, i) =>
          (await dir.getFileHandle(String(first + i))).getFile()));
        for (const file of batch) {
          if (!file.size) throw new Error('missing');
          parts?.push(file);
          size += file.size;
        }
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') throw new Error('missing');
      throw error;
    }
    if (size !== bytes) throw new Error('missing');
  }
  return {
    verify: inspect,
    async slots() {
      try {
        const media = await root.getDirectoryHandle('offline-media') as FileSystemDirectoryHandle & {
          values(): AsyncIterable<FileSystemHandle>;
        };
        const slots: string[] = [];
        for await (const entry of media.values()) if (entry.kind === 'directory' && /^[\w-]+$/.test(entry.name)) slots.push(entry.name);
        return slots;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return [];
        throw error;
      }
    },
    async write(slotId, fileId, index, bytes) {
      const dir = await directory(slotId, fileId, true);
      const file = await dir.getFileHandle(String(index), { create: true }) as WorkerFile;
      const handle = await file.createSyncAccessHandle();
      try {
        // An interrupted process may have written this chunk before committing its index.
        handle.truncate(0);
        for (let at = 0; at < bytes.length;) {
          const written = handle.write(bytes.subarray(at), { at });
          if (!written) throw new Error('storage');
          at += written;
        }
        handle.flush();
      } finally { handle.close(); }
    },
    async parts(slotId, fileId, count, bytes) {
      const parts: File[] = [];
      await inspect(slotId, fileId, count, bytes, () => true, parts);
      return parts;
    },
    async remove(slotId, fileId) {
      try {
        const parent = fileId ? await slotDirectory(slotId, false) : await root.getDirectoryHandle('offline-media');
        await parent.removeEntry(fileId ?? slotId, { recursive: true });
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
    },
  };
}
