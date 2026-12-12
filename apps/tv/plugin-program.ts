import type { SourceAccess } from '@mediamanager/host-core/source-runtime';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { commentPort, type CommentVM } from './danmaku-port.ts';
import { commentServices } from './danmaku-services.ts';

export interface TVProgram { manifest: unknown; bytecode(): string }
export interface TVPluginHost {
  open(image: string): Promise<CommentVM>;
  fetch: typeof fetch;
  sha256(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
}

/** Owns the heap even while the asynchronous Expo SharedObject constructor is running. */
export function openPluginPort(host: Pick<TVPluginHost, 'open'>, program: TVProgram,
  service: Parameters<typeof commentPort>[1], dispose: () => void) {
  const vm = host.open(program.bytecode());
  return commentPort({
    async exchange(message) { return (await vm).exchange(message); },
    release() { return vm.then(value => value.release(), () => {}); },
  }, service, dispose);
}

export function openProgram(host: TVPluginHost, program: TVProgram, storage: ScopedStorage, authorize: SourceAccess['authorize']) {
  const services = commentServices(storage, host.fetch, host.sha256, authorize);
  const lifetime = new AbortController();
  const writes = new Set<Promise<unknown>>();
  const port = openPluginPort(host, program, async (name, args) => {
    const result = services.service(name, args);
    if (name !== 'set' && name !== 'delete') return result;
    writes.add(result);
    try { return await result; } finally { writes.delete(result); }
  }, () => { lifetime.abort(); services.dispose(); });
  return { call: port.call, http: services.http, lifetime: lifetime.signal,
    async close() { await Promise.all([port.close(), Promise.allSettled(writes)]); } };
}
export type PluginInstance = ReturnType<typeof openProgram>;
