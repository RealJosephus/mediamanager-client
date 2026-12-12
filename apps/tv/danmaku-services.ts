import type { SourceAccess } from '@mediamanager/host-core/source-runtime';
import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { pluginHttp } from './plugin-http.ts';

export function commentServices(storage: ScopedStorage, fetchText: typeof fetch, sha256: (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>,
  authorize?: SourceAccess['authorize'], bounded = !authorize) {
  const http = pluginHttp(fetchText, authorize, bounded);
  const timers = new Map<number, () => void>();
  async function service(method: string, args: unknown[]) {
    const [arg, value] = args;
    switch (method) {
      case 'get': return storage.get(String(arg));
      case 'set': return storage.set(String(arg), String(value));
      case 'delete': return storage.delete(String(arg));
      case 'listKeys': return storage.listKeys();
      case 'digest':
        if (arg !== 'SHA-256') throw new Error('unsupported');
        return toBase64(new Uint8Array(await sha256(fromBase64(String(value)))));
      case 'timer': return new Promise<void>(resolve => {
        const id = Number(arg);
        if (timers.has(id) || timers.size >= 4096) throw new Error('timer');
        const timer = setTimeout(() => { timers.delete(id); resolve(); }, Math.min(15 * 60_000, Math.max(0, Number(value))));
        timers.set(id, () => { clearTimeout(timer); timers.delete(id); resolve(); });
      });
      case 'clearTimer': return timers.get(Number(arg))?.();
      default: return http.service(method, args);
    }
  }
  return { service, http, dispose() {
    http.dispose();
    for (const cancel of timers.values()) cancel();
  } };
}
