import { claimGroup, socketLocks } from './realtime-locks';
import { isTauri } from '@tauri-apps/api/core';
import { nativeLibrarySocket } from './native-library-socket';
import type { ReceiverTransport } from '@mediamanager/app-state/playback-receiver';
import {
  createTransportPool, realtimeChannelName, type LibraryRealtimeNotice, type RealtimeRelay, type RealtimeRequest,
  type RealtimeSlot, type ReceiverListener, type WorkerReply,
} from './library-realtime-sockets';

interface RealtimeTransport {
  replace(slots: readonly RealtimeSlot[]): void;
  probe?(): void;
  claim(slotId: string, receiver?: ReceiverListener): Promise<() => void>;
  close(): void;
}

type Listener = (notice: LibraryRealtimeNotice) => void;
// Tauri runs a single library WebView. Keep the same socket pool across remounts on WebViews
// without cross-tab coordination, including while a previous socket is still closing.
const nativeOwners = new Map<Listener, readonly RealtimeSlot[]>();
const nativeClaims = new Set<string>();
let nativeSockets: ReturnType<typeof createTransportPool> | undefined;
function openNativeTransport(notify: Listener): RealtimeTransport {
  const sockets = nativeSockets ??= createTransportPool(notice => {
    for (const [listener, slots] of nativeOwners) if (slots.some(slot => slot.slotId === notice.slotId)) listener(notice);
  }, undefined, undefined, isTauri() ? nativeLibrarySocket : undefined);
  const reconcile = () => sockets.replace(Array.from(nativeOwners.values()).flat());
  return {
    replace(slots) {
      const previous = nativeOwners.get(notify);
      nativeOwners.set(notify, slots);
      reconcile();
      for (const { slotId } of slots) if (!previous?.some(slot => slot.slotId === slotId) && sockets.isConnected(slotId))
        notify({ type: 'connected', slotId });
    },
    async claim(slotId, receiver) {
      if (nativeClaims.has(slotId)) throw new Error('group-in-use');
      const release = receiver && sockets.listen(slotId, receiver);
      nativeClaims.add(slotId);
      return () => { nativeClaims.delete(slotId); release?.(); };
    },
    close() { nativeOwners.delete(notify); reconcile(); },
  };
}

function openFallback(notify: Listener, native: boolean): RealtimeTransport | undefined {
  const locks = socketLocks(id => { sockets.reconnect(id); });
  if (!locks || typeof BroadcastChannel !== 'function') return native ? openNativeTransport(notify) : undefined;
  const relay = new BroadcastChannel(realtimeChannelName);
  let retired = false;
  const sockets = createTransportPool(notice => {
    if (!retired) notify(notice);
    relay.postMessage(notice);
  }, locks, relay);
  const claims = new Set<string>();
  let previous = new Map<string, string>();
  relay.onmessage = ({ data }: MessageEvent<RealtimeRelay>) => {
    if (data.type === 'admin-topics' || data.type === 'admin-probe') sockets.receive(data);
    else if (data.type === 'retire') sockets.reconnect(data.slotId);
    else if (data.type === 'probe') {
      if (sockets.isConnected(data.slotId)) relay.postMessage({ type: 'connected', slotId: data.slotId });
    } else notify(data);
  };
  return {
    replace(slots) {
      for (const slotId of claims) if (!slots.some(slot =>
        slot.slotId === slotId && slot.url === previous.get(slotId) && slot.syncMessageTypes?.length)) {
        relay.postMessage({ type: 'retire', slotId });
        sockets.reconnect(slotId);
      }
      sockets.replace(slots);
      for (const { slotId } of slots) if (!previous.has(slotId)) relay.postMessage({ type: 'probe', slotId });
      previous = new Map(slots.map(slot => [slot.slotId, slot.url]));
    },
    async claim(slotId, receiver) {
      if (receiver) return sockets.listen(slotId, receiver);
      claims.add(slotId);
      return () => { claims.delete(slotId); };
    },
    close() {
      retired = true;
      relay.onmessage = null;
      for (const slotId of claims) relay.postMessage({ type: 'retire', slotId });
      void sockets.close().finally(() => relay.close());
    },
  };
}

export function openLibraryRealtime(listener: Listener, native = false) {
  let slots: readonly RealtimeSlot[] = [];
  let transport: RealtimeTransport | undefined;
  const releases = new Map<string, { release(): void; receiver?: ReceiverListener }>();
  const permissions = new Map<string, { sync: boolean; receive: boolean }>();
  function revoke(id: string) {
    const active = releases.get(id);
    if (!active) return;
    active.release();
    active.receiver?.({ event: 'revoked' });
  }
  function retire() {
    transport?.close();
    transport = undefined;
    for (const id of releases.keys()) revoke(id);
  }
  let suspended = native && document.visibilityState === 'hidden', closed = false;
  const connected = new Set<string>();
  function notify(notice: LibraryRealtimeNotice) {
    if (closed || !notice || suspended && notice.type !== 'disconnected') return;
    const slot = slots.find(entry => entry.slotId === notice.slotId);
    if (!slot) return;
    if (notice.type === 'playback-settings') {
      if (Object.values(slot.invalidationTypes).includes('playback-settings')) listener({ type: notice.type, slotId: slot.slotId });
      return;
    }
    if (notice.type === 'admin-update') {
      if (slot.adminTopics?.includes(notice.topic) && Object.hasOwn(slot.adminFeeds ?? {}, notice.topic)) listener(notice);
      return;
    }
    if (notice.type === 'group-frame') {
      if (!connected.has(slot.slotId) || !slot.syncMessageTypes?.length || !notice.message || typeof notice.message !== 'object') return;
      const type = (notice.message as Record<string, unknown>)[slot.messageTypeField];
      if (typeof type !== 'string' || !slot.syncMessageTypes.includes(type)) return;
    }
    if (notice.type === 'connected') {
      if (connected.has(notice.slotId)) return;
      connected.add(notice.slotId);
    }
    if (notice.type === 'disconnected' && !connected.delete(notice.slotId)) return;
    if (notice.type === 'catalog' || notice.type === 'user-state' || notice.type === 'configuration-changed' || notice.type === 'connected' || notice.type === 'disconnected'
      || notice.type === 'recordings-changed' || notice.type === 'access-review' || notice.type === 'group-frame') {
      listener(notice);
    }
  }

  function openTransport(): RealtimeTransport | undefined {
    // Shared workers have no native IPC. Keep the authenticated stream on
    // the same device transport as media and the library's HTTP requests.
    if (native && (isTauri() || !navigator.locks)) return openNativeTransport(notify);
    if (typeof SharedWorker !== 'function') return openFallback(notify, native);
    let worker: SharedWorker;
    try {
      worker = new SharedWorker(new URL('./library-realtime-worker.ts', import.meta.url), {
        name: 'mediamanager.library.realtime', type: 'module',
      });
    } catch { return openFallback(notify, native); }
    const { port } = worker;
    const claims = new Map<string, (granted: boolean) => void>();
    const receivers = new Map<string, ReceiverListener>();
    let ping: ReturnType<typeof setInterval> | undefined;
    let response: ReturnType<typeof setTimeout> | undefined;
    let stopped = false, sequence = 0;
    const send = (request: RealtimeRequest) => port.postMessage(request);
    const timeout = setTimeout(fallback, 4000);
    // Frozen pages can miss the worker's lease and never receive another message.
    // A successful postMessage alone says nothing about the remote port.
    function probe() {
      if (stopped || response !== undefined) return;
      response = setTimeout(fallback, 10_000);
      send({ type: 'ping', sequence: ++sequence });
    }
    const shared = {
      probe,
      replace(next: readonly RealtimeSlot[]) { send({ type: 'slots', slots: next }); },
      claim(slotId: string, receiver?: ReceiverListener) {
        return new Promise<() => void>((resolve, reject) => {
          if (stopped || claims.has(slotId)) { reject(new Error('group-in-use')); return; }
          const deadline = setTimeout(fallback, 10_000);
          claims.set(slotId, granted => {
            clearTimeout(deadline);
            claims.delete(slotId);
            if (granted) {
              if (receiver) receivers.set(slotId, receiver);
              resolve(() => {
                receivers.delete(slotId);
                if (!stopped) send({ type: 'release', slotId });
              });
            }
            else reject(new Error(stopped ? 'disconnected' : 'group-in-use'));
          });
          send({ type: 'claim', slotId, receiver: !!receiver });
        });
      },
      close() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timeout);
        clearTimeout(response);
        clearInterval(ping);
        port.removeEventListener('close', fallback);
        for (const finish of claims.values()) finish(false);
        receivers.clear();
        send({ type: 'close' });
        port.close();
      },
    };
    function fallback() {
      if (stopped) return;
      retire();
      for (const slotId of connected) notify({ type: 'disconnected', slotId });
      transport = openFallback(notify, native);
      transport?.replace(slots);
    }
    port.addEventListener('close', fallback);
    worker.onerror = port.onmessageerror = fallback;
    port.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (stopped) return;
      if (data.type === 'ready') {
        clearTimeout(timeout);
        ping ??= setInterval(probe, 20_000);
      } else if (data.type === 'pong') {
        if (sequence === data.sequence) { clearTimeout(response); response = undefined; }
      } else if (data.type === 'claim') claims.get(data.slotId)?.(data.granted);
      else if (data.type === 'receiver') receivers.get(data.slotId)?.(data.signal);
      else notify(data);
    };
    return shared;
  }

  function suspend() {
    suspended = true;
    for (const slotId of connected) notify({ type: 'disconnected', slotId, detaching: true });
    retire();
  }
  function refresh() {
    if (closed || suspended || !slots.length) return;
    transport ??= openTransport();
    transport?.replace(slots);
  }
  function resume() { suspended = false; refresh(); transport?.probe?.(); }
  function renew() {
    if (native && document.visibilityState === 'hidden') suspend();
    else if (document.visibilityState === 'visible') resume();
  }
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', renew);
  return {
    isConnected: (slotId: string) => connected.has(slotId),
    connections: () => [...slots],
    async claim(slotId: string, receiver?: ReceiverListener) {
      const owner = transport;
      if ((!receiver && !connected.has(slotId)) || !owner) throw new Error('disconnected');
      const permission = permissions.get(slotId);
      if (!permission || !(receiver ? permission.receive : permission.sync)) throw Error('forbidden');
      const valid = () => owner === transport && (receiver || connected.has(slotId)) && permissions.get(slotId) === permission;
      if (releases.has(slotId)) throw Error('group-in-use');
      const lock = navigator.locks || (!native && typeof indexedDB !== 'undefined');
      const unlock = lock ? await claimGroup(slotId, () => {
        if (transport === owner) { suspend(); resume(); }
      }) : undefined;
      try {
        if (!valid()) throw Error('disconnected');
        const releaseOwner = await owner.claim(slotId, receiver);
        if (!valid()) { releaseOwner(); throw Error('disconnected'); }
        const release = () => {
          if (releases.get(slotId)?.release !== release) return;
          releases.delete(slotId);
          try { releaseOwner(); } finally { unlock?.(); }
        };
        releases.set(slotId, { release, receiver });
        return release;
      } catch (reason) { unlock?.(); throw reason; }
    },
    replace(next: readonly RealtimeSlot[]) {
      if (closed) return;
      const revoked: string[] = [];
      for (const previous of slots) {
        const { slotId } = previous, current = next.find(slot => slot.slotId === slotId);
        const changed = current?.url !== previous.url;
        if (changed) notify({ type: 'disconnected', slotId, detaching: true });
        if (changed || !!previous.syncMessageTypes?.length !== !!current?.syncMessageTypes?.length ||
            !!previous.deviceMessageTypes?.length !== !!current?.deviceMessageTypes?.length) {
          permissions.delete(slotId);
          if (changed || !(releases.get(slotId)?.receiver ? current?.deviceMessageTypes : current?.syncMessageTypes)?.length) revoked.push(slotId);
        }
      }
      for (const slot of next) if (!permissions.has(slot.slotId)) permissions.set(slot.slotId,
        { sync: !!slot.syncMessageTypes?.length, receive: !!slot.deviceMessageTypes?.length });
      slots = next;
      if (next.length) refresh();
      else retire();
      for (const id of revoked) revoke(id);
    },
    close() {
      if (closed) return;
      closed = true;
      slots = [];
      permissions.clear();
      connected.clear();
      suspend();
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', renew);
    },
  };
}

export function receiverTransport(realtime: ReturnType<typeof openLibraryRealtime>): ReceiverTransport {
  return (notify, receive, revoked) => {
    let active: RealtimeSlot | undefined;
    let generation = 0;
    let release: (() => void) | undefined;
    let pending = Promise.resolve();
    function replace([slot]: RealtimeSlot[]) {
      if (slot?.slotId === active?.slotId && slot?.url === active?.url) return;
      active = slot;
      const current = ++generation;
      release?.();
      release = undefined;
      if (!slot) return;
      const { slotId } = slot;
      pending = pending.then(async () => {
        if (current !== generation) return;
        if (!realtime.connections().some(row => row.slotId === slotId && row.url === slot.url
            && row.deviceMessageTypes?.length)) throw Error('forbidden');
        // A transport may already own the socket when it gets the claim.
        // Wait for the cross-tab lock and the final permission check.
        let connected = false;
        const unlock = await realtime.claim(slotId, signal => {
          if (current !== generation) return;
          if (signal.event === 'revoked') { revoked(); return; }
          if (signal.event === 'command') {
            if (release && connected) receive(slotId, signal.message);
            return;
          }
          connected = signal.event === 'connected';
          if (release) notify({ type: signal.event, slotId });
        });
        if (current !== generation) { unlock(); return; }
        release = unlock;
        if (connected) notify({ type: 'connected', slotId });
      }).catch(() => { if (current === generation) revoked(); });
    }
    return { replace, close() { replace([]); return pending; } };
  };
}
