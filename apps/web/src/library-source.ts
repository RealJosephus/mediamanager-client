import type { ConnectionSlot } from '@mediamanager/host-core';
import { attachLibraryHost, type LibraryHost } from './library-host-port';
export { newLibraryId as createDeviceId } from './library-hub';
import type {
  ConnectSlotRequest, createLibraryHub, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo,
} from './library-hub';

type Hub = ReturnType<typeof createLibraryHub>;
type Commands = Hub;

export type {
  ConnectionSlot, ConnectSlotRequest, LibraryBook, LibraryEpisode, LibraryMovie, LibraryNextUpPage,
  LibraryPage, LibrarySeries, LibrarySeriesPage, LibraryStream, MergedBrowseResult, MergedCatalogEntry,
  MergedSourceRef, RegisteredSourcePluginInfo,
};

export type LibraryRequest = {
  [K in keyof Commands]: { id: number; method: K; args: Parameters<Commands[K]> }
}[keyof Commands];

export function openLibrarySource(host?: LibraryHost) {
  const worker = new Worker(new URL('./library-worker.ts', import.meta.url), { type: 'module' });
  let closeHost: (() => void) | undefined;
  if (host) {
    const channel = new MessageChannel();
    closeHost = attachLibraryHost(channel.port1, host);
    worker.postMessage({ hostPort: channel.port2 }, [channel.port2]);
  }
  const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mediamanager.library.slots') : undefined;
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  let serial = 0, closed = false, closing = false;
  function terminate() {
    closed = true;
    closeHost?.();
    changes?.close();
    for (const caller of pending.values()) caller.reject(new Error('request'));
    pending.clear();
    worker.terminate();
  }
  worker.onerror = worker.onmessageerror = terminate;
  worker.onmessage = ({ data }: MessageEvent<{ id: number; error?: string; value?: unknown }>) => {
    const caller = pending.get(data.id);
    if (!caller) return;
    pending.delete(data.id);
    if (data.error) caller.reject(new Error(data.error));
    else caller.resolve(data.value);
  };
  function call<K extends keyof Commands>(method: K, ...args: Parameters<Commands[K]>) {
    return new Promise<Awaited<ReturnType<Commands[K]>>>((resolve, reject) => {
      if (closed) { reject(new Error('request')); return; }
      const id = ++serial;
      pending.set(id, { resolve: value => {
        if (!closing && (method === 'connectSlot' || method === 'removeSlot' || method === 'signOut' || method === 'setPluginEnabled'
          || method === 'moveSlot')) changes?.postMessage('changed');
        resolve(value as Awaited<ReturnType<Commands[K]>>);
      }, reject });
      worker.postMessage({ id, method, args });
    });
  }
  return {
    call,
    subscribe(listener: () => void) { if (changes) changes.onmessage = listener; },
    close() {
      if (closing || closed) return;
      closing = true;
      void call('release').catch(() => {}).finally(terminate);
    },
  };
}
