import {
  createRealtimeSockets, realtimeChannelName, type LibraryRealtimeNotice, type RealtimeRequest, type RealtimeSlot,
} from './library-realtime-sockets';

interface RealtimeTransport {
  replace(slots: readonly RealtimeSlot[]): void;
  close(): void;
}

function openFallback(notify: (notice: LibraryRealtimeNotice) => void): RealtimeTransport | undefined {
  if (!navigator.locks || typeof BroadcastChannel !== 'function') return;
  const relay = new BroadcastChannel(realtimeChannelName);
  const sockets = createRealtimeSockets(notice => { notify(notice); relay.postMessage(notice); }, navigator.locks);
  relay.onmessage = ({ data }: MessageEvent<LibraryRealtimeNotice>) => notify(data);
  return {
    replace: sockets.replace,
    close() { void sockets.close().finally(() => relay.close()); },
  };
}

export function openLibraryRealtime(listener: (notice: LibraryRealtimeNotice) => void) {
  let slots: readonly RealtimeSlot[] = [];
  let transport: RealtimeTransport | undefined;
  let suspended = false;
  function notify(notice: LibraryRealtimeNotice) {
    if (!notice || !slots.some(slot => slot.slotId === notice.slotId)) return;
    if (notice.type === 'catalog' || notice.type === 'user-state' || notice.type === 'connected' || notice.type === 'disconnected') {
      listener(notice);
    }
  }

  function openTransport(): RealtimeTransport | undefined {
    if (typeof SharedWorker !== 'function') return openFallback(notify);
    let worker: SharedWorker;
    try {
      worker = new SharedWorker(new URL('./library-realtime-worker.ts', import.meta.url), {
        name: 'mediamanager.library.realtime', type: 'module',
      });
    } catch { return openFallback(notify); }
    const { port } = worker;
    let ping: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    const send = (request: RealtimeRequest) => port.postMessage(request);
    const timeout = setTimeout(fallback, 4000);
    const shared = {
      replace(next: readonly RealtimeSlot[]) { send({ type: 'slots', slots: next }); },
      close() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timeout);
        clearInterval(ping);
        send({ type: 'close' });
        port.close();
      },
    };
    function fallback() {
      if (stopped) return;
      shared.close();
      transport = openFallback(notify);
      transport?.replace(slots);
    }
    worker.onerror = port.onmessageerror = fallback;
    port.onmessage = ({ data }: MessageEvent<LibraryRealtimeNotice | { type: 'ready' }>) => {
      if (stopped) return;
      if (data.type === 'ready') {
        clearTimeout(timeout);
        ping = setInterval(() => send({ type: 'ping' }), 20_000);
      } else notify(data);
    };
    return shared;
  }

  function suspend() {
    suspended = true;
    transport?.close();
    transport = undefined;
  }
  function refresh() {
    if (suspended || !slots.length) return;
    transport ??= openTransport();
    transport?.replace(slots);
  }
  function resume() { suspended = false; refresh(); }
  function renew() { if (document.visibilityState === 'visible') refresh(); }
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', renew);
  return {
    replace(next: readonly RealtimeSlot[]) {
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
