import {
  createRealtimeSockets, realtimeChannelName, type GroupClaim, type LibraryRealtimeNotice, type RealtimeRelay, type RealtimeRequest, type RealtimeSlot,
} from './library-realtime-sockets';

interface RealtimeTransport {
  replace(slots: readonly RealtimeSlot[]): void;
  claim(slotId: string): Promise<() => void>;
  close(): void;
}

type Listener = (notice: LibraryRealtimeNotice) => void;
// Tauri runs a single library WebView. Keep the same socket pool across remounts on WebViews
// without cross-tab coordination, including while a previous socket is still closing.
const nativeOwners = new Map<Listener, readonly RealtimeSlot[]>();
const nativeClaims = new Set<string>();
let nativeSockets: ReturnType<typeof createRealtimeSockets> | undefined;
function openNativeTransport(notify: Listener): RealtimeTransport {
  const sockets = nativeSockets ??= createRealtimeSockets(notice => {
    for (const [listener, slots] of nativeOwners) if (slots.some(slot => slot.slotId === notice.slotId)) listener(notice);
  });
  const reconcile = () => sockets.replace(Array.from(nativeOwners.values()).flat());
  return {
    replace(slots) {
      const previous = nativeOwners.get(notify);
      nativeOwners.set(notify, slots);
      reconcile();
      for (const { slotId } of slots) if (!previous?.some(slot => slot.slotId === slotId) && sockets.isConnected(slotId))
        notify({ type: 'connected', slotId });
    },
    async claim(slotId) {
      if (nativeClaims.has(slotId)) throw new Error('group-in-use');
      nativeClaims.add(slotId);
      return () => { nativeClaims.delete(slotId); };
    },
    close() { nativeOwners.delete(notify); reconcile(); },
  };
}

function openFallback(notify: Listener, native: boolean): RealtimeTransport | undefined {
  if (!navigator.locks || typeof BroadcastChannel !== 'function') return native ? openNativeTransport(notify) : undefined;
  const relay = new BroadcastChannel(realtimeChannelName);
  const sockets = createRealtimeSockets(notice => { notify(notice); relay.postMessage(notice); }, navigator.locks);
  const claims = new Set<string>();
  let previous = new Set<string>();
  relay.onmessage = ({ data }: MessageEvent<RealtimeRelay>) => {
    if (data.type === 'retire') sockets.reconnect(data.slotId);
    else if (data.type === 'probe') {
      if (sockets.isConnected(data.slotId)) relay.postMessage({ type: 'connected', slotId: data.slotId });
    } else notify(data);
  };
  return {
    replace(slots) {
      sockets.replace(slots);
      for (const { slotId } of slots) if (!previous.has(slotId)) relay.postMessage({ type: 'probe', slotId });
      previous = new Set(slots.map(slot => slot.slotId));
    },
    async claim(slotId) {
      claims.add(slotId);
      return () => { claims.delete(slotId); };
    },
    close() {
      for (const slotId of claims) relay.postMessage({ type: 'retire', slotId });
      void sockets.close().finally(() => relay.close());
    },
  };
}

export function openLibraryRealtime(listener: Listener, native = false) {
  let slots: readonly RealtimeSlot[] = [];
  let transport: RealtimeTransport | undefined;
  let suspended = native && document.visibilityState === 'hidden';
  const connected = new Set<string>();
  function notify(notice: LibraryRealtimeNotice) {
    if (!notice || !slots.some(slot => slot.slotId === notice.slotId)) return;
    if (notice.type === 'connected') {
      if (connected.has(notice.slotId)) return;
      connected.add(notice.slotId);
    }
    if (notice.type === 'disconnected') connected.delete(notice.slotId);
    if (notice.type === 'catalog' || notice.type === 'user-state' || notice.type === 'connected' || notice.type === 'disconnected'
      || notice.type === 'group-frame') {
      listener(notice);
    }
  }

  function openTransport(): RealtimeTransport | undefined {
    if (typeof SharedWorker !== 'function') return openFallback(notify, native);
    let worker: SharedWorker;
    try {
      worker = new SharedWorker(new URL('./library-realtime-worker.ts', import.meta.url), {
        name: 'mediamanager.library.realtime', type: 'module',
      });
    } catch { return openFallback(notify, native); }
    const { port } = worker;
    const claims = new Map<string, (granted: boolean) => void>();
    let ping: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    const send = (request: RealtimeRequest) => port.postMessage(request);
    const timeout = setTimeout(fallback, 4000);
    const shared = {
      replace(next: readonly RealtimeSlot[]) { send({ type: 'slots', slots: next }); },
      claim(slotId: string) {
        return new Promise<() => void>((resolve, reject) => {
          if (stopped || claims.has(slotId)) { reject(new Error('group-in-use')); return; }
          claims.set(slotId, granted => {
            claims.delete(slotId);
            if (granted) resolve(() => { if (!stopped) send({ type: 'release', slotId }); });
            else reject(new Error('group-in-use'));
          });
          send({ type: 'claim', slotId });
        });
      },
      close() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timeout);
        clearInterval(ping);
        for (const finish of claims.values()) finish(false);
        send({ type: 'close' });
        port.close();
      },
    };
    function fallback() {
      if (stopped) return;
      shared.close();
      for (const slotId of connected) notify({ type: 'disconnected', slotId });
      transport = openFallback(notify, native);
      transport?.replace(slots);
    }
    worker.onerror = port.onmessageerror = fallback;
    port.onmessage = ({ data }: MessageEvent<LibraryRealtimeNotice | GroupClaim | { type: 'ready' }>) => {
      if (stopped) return;
      if (data.type === 'ready') {
        clearTimeout(timeout);
        ping = setInterval(() => send({ type: 'ping' }), 20_000);
      } else if (data.type === 'claim') claims.get(data.slotId)?.(data.granted);
      else notify(data);
    };
    return shared;
  }

  function suspend() {
    suspended = true;
    for (const slotId of connected) notify({ type: 'disconnected', slotId, detaching: true });
    transport?.close();
    transport = undefined;
  }
  function refresh() {
    if (suspended || !slots.length) return;
    transport ??= openTransport();
    transport?.replace(slots);
  }
  function resume() { suspended = false; refresh(); }
  function renew() {
    if (native && document.visibilityState === 'hidden') suspend();
    else if (document.visibilityState === 'visible') { if (native) resume(); else refresh(); }
  }
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', renew);
  return {
    isConnected: (slotId: string) => connected.has(slotId),
    async claim(slotId: string) {
      const owner = transport;
      if (!connected.has(slotId) || !owner) throw new Error('disconnected');
      if (!navigator.locks) return owner.claim(slotId);
      return new Promise<() => void>((resolve, reject) => {
        void navigator.locks.request('mediamanager.library.group:' + slotId, { ifAvailable: true }, async lock => {
          if (!lock) { reject(new Error('group-in-use')); return; }
          if (owner !== transport || !connected.has(slotId)) throw new Error('disconnected');
          const releaseOwner = await owner.claim(slotId);
          await new Promise<void>(unlock => resolve(() => { releaseOwner(); unlock(); }));
        }).catch(reject);
      });
    },
    replace(next: readonly RealtimeSlot[]) {
      for (const slotId of connected) if (!next.some(slot => slot.slotId === slotId)) notify({ type: 'disconnected', slotId });
      slots = next;
      if (next.length) refresh();
      else { transport?.close(); transport = undefined; }
    },
    close() {
      slots = [];
      suspend();
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', renew);
    },
  };
}
