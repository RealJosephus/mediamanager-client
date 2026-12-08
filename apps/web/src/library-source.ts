import type { connectCatalog } from '../../../packages/plugins/source-mediamanager/catalog.mjs';

type Catalog = Awaited<ReturnType<typeof connectCatalog>>;
type Commands = Pick<Catalog, 'browse' | 'browseSeries' | 'seriesSeasons' | 'seasonEpisodes' | 'nextUp' | 'details' | 'signOut' | 'prepare' | 'update'> & {
  connect(input: Omit<Parameters<typeof connectCatalog>[0], 'version'>): Promise<string>;
};
export type LibraryPage = Awaited<ReturnType<Catalog['browse']>>;
export type LibrarySeriesPage = Awaited<ReturnType<Catalog['browseSeries']>>;
export type LibrarySeries = Awaited<ReturnType<Catalog['seriesSeasons']>>;
export type LibraryEpisode = Awaited<ReturnType<Catalog['seasonEpisodes']>>[number];
export type LibraryNextUpPage = Awaited<ReturnType<Catalog['nextUp']>>;
export type LibraryMovie = Awaited<ReturnType<Catalog['details']>>;
export type LibraryStream = Awaited<ReturnType<Catalog['prepare']>>;
export type LibraryRequest = {
  [K in keyof Commands]: { id: number; method: K; args: Parameters<Commands[K]> }
}[keyof Commands];

export function tabDeviceId() {
  const key = 'mediamanager.library.device';
  try {
    const saved = sessionStorage.getItem(key);
    if (saved && /^[\da-f]{32}$/.test(saved)) return saved;
  } catch { /* Storage is optional for a tab-scoped connection. */ }
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  try { sessionStorage.setItem(key, id); } catch { /* Keep the connection in memory. */ }
  return id;
}

export function openLibrarySource() {
  const worker = new Worker(new URL('./library-worker.ts', import.meta.url), { type: 'module' });
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  let serial = 0, closed = false;
  function terminate() {
    closed = true;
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
      pending.set(id, { resolve: value => resolve(value as Awaited<ReturnType<Commands[K]>>), reject });
      worker.postMessage({ id, method, args });
    });
  }
  return { call, close() { void call('signOut').catch(() => {}).finally(terminate); } };
}
