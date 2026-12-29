import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { DownloadFiles } from '../../packages/app-state/src/offline-downloads.ts';

export async function deviceFiles(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tv-originals-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const writes: number[] = [];
  const files: DownloadFiles<string> = {
    slots: () => readdir(root),
    async fileSize(slot, file, trimTo) {
      const path = join(root, slot, file);
      try {
        const { size } = await stat(path);
        if (!trimTo || size <= trimTo) return size;
        await truncate(path, trimTo);
        return (await stat(path)).size;
      } catch (reason) {
        if ((reason as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw reason;
      }
    },
    async write(slot, file, _index, offset, data) {
      await mkdir(join(root, slot), { recursive: true });
      if (offset) assert.equal((await stat(join(root, slot, file))).size, offset);
      writes.push(offset);
      await appendFile(join(root, slot, file), data);
    },
    async open({ slotId }, file, _count, bytes) {
      const path = join(root, slotId, file);
      if ((await stat(path).catch(() => undefined))?.size !== bytes) throw Error('missing');
      return path;
    },
    async remove(slot, file) { await rm(join(root, slot, file ?? ''), { force: true, recursive: !file }); },
  };
  return { root, files, writes };
}
