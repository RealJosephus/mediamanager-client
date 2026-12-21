import type { RealtimeSlot } from './library.ts';

export type LibraryRealtimeNotice =
  | { slotId: string; type: 'catalog' | 'user-state' | 'configuration-changed' | 'connected' }
  | { slotId: string; type: 'disconnected'; detaching?: boolean }
  | { slotId: string; type: 'group-frame'; message: unknown };

type DeviceListener = (slotId: string, message: unknown) => void;

function openSocket(current: () => RealtimeSlot, signal: AbortSignal, notify: (notice: LibraryRealtimeNotice) => void,
  receive?: DeviceListener): Promise<number> {
  return new Promise(resolve => {
    const slot = current();
    let socket: WebSocket;
    try { socket = new WebSocket(slot.url); } catch { resolve(0); return; }
    let openedAt: number | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stop = () => socket.close();
    const timeout = setTimeout(stop, 12_000);
    signal.addEventListener('abort', stop, { once: true });

    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      if (signal.aborted) { stop(); return; }
      openedAt = performance.now();
      notify({ slotId: slot.slotId, type: 'connected' });
    });
    socket.addEventListener('close', () => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      signal.removeEventListener('abort', stop);
      if (openedAt !== undefined) notify({ slotId: slot.slotId, type: 'disconnected' });
      resolve(openedAt === undefined ? 0 : performance.now() - openedAt);
    }, { once: true });
    socket.addEventListener('message', ({ data }) => {
      if (signal.aborted || typeof data !== 'string' || data.length > 4 * 1024 * 1024) return;
      // The session can lose receiver or group access without changing its socket URL.
      const slot = current();
      let message: Record<string, unknown> | null;
      try { message = JSON.parse(data); } catch { return; }
      const type = message?.[slot.messageTypeField];
      if (typeof type !== 'string') return;
      const keepAlive = slot.keepAlive;
      if (keepAlive && type === keepAlive.requestType) {
        const timeout = message?.[keepAlive.timeoutField];
        const interval = typeof timeout === 'number' && Number.isFinite(timeout)
          ? Math.max(1000, Math.min(30_000, timeout * 500)) : 30_000;
        const reply = () => { if (socket.readyState === WebSocket.OPEN) socket.send(keepAlive.reply); };
        clearInterval(heartbeat);
        reply();
        heartbeat = setInterval(reply, interval);
      } else if (receive && slot.deviceMessageTypes?.includes(type)) {
        receive(slot.slotId, message);
      } else if (slot.syncMessageTypes?.includes(type)) {
        notify({ slotId: slot.slotId, type: 'group-frame', message });
      } else if (Object.hasOwn(slot.invalidationTypes, type)) {
        const invalidation = slot.invalidationTypes[type];
        if (invalidation === 'catalog' || invalidation === 'user-state' || invalidation === 'configuration-changed') notify({ slotId: slot.slotId, type: invalidation });
      }
    });
  });
}

function retryDelay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    const stop = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      resolve();
    };
    const timeout = setTimeout(stop, milliseconds);
    signal.addEventListener('abort', stop, { once: true });
  });
}

interface SocketLocks {
  request(name: string, options: { signal: AbortSignal }, run: () => Promise<void>): Promise<unknown>;
}

export function createRealtimeSockets(notify: (notice: LibraryRealtimeNotice) => void, locks?: SocketLocks, receive?: DeviceListener) {
  const connected = new Set<string>();
  const active = new Map<string, { slot: RealtimeSlot; abort: AbortController; stopped: Promise<void> }>();
  const retiring = new Map<string, Promise<void>>();

  function remove(slotId: string) {
    const connection = active.get(slotId);
    if (!connection) return;
    active.delete(slotId);
    connected.delete(slotId);
    retiring.set(slotId, connection.stopped);
    connection.abort.abort();
    void connection.stopped.then(() => {
      if (retiring.get(slotId) === connection.stopped) retiring.delete(slotId);
    });
  }

  function replace(slots: readonly RealtimeSlot[]) {
    const byId = new Map(slots.map(slot => [slot.slotId, slot]));
    for (const [id, connection] of active) {
      const next = byId.get(id), previous = connection.slot;
      if (!next || next.url !== previous.url || next.keepAlive?.requestType !== previous.keepAlive?.requestType
        || next.keepAlive?.reply !== previous.keepAlive?.reply || next.keepAlive?.timeoutField !== previous.keepAlive?.timeoutField) {
        remove(id);
      } else connection.slot = next;
    }
    for (const slot of byId.values()) {
      if (active.has(slot.slotId)) continue;
      const abort = new AbortController();
      const { signal } = abort;
      const run = async () => {
        let failures = 0;
        while (!signal.aborted) {
          const uptime = await openSocket(() => active.get(slot.slotId)?.slot ?? slot, signal, notice => {
            if (notice.type === 'connected') connected.add(slot.slotId);
            if (notice.type === 'disconnected') connected.delete(slot.slotId);
            notify(notice);
          }, receive);
          failures = uptime > 30_000 ? 0 : Math.min(failures + 1, 5);
          await retryDelay(Math.min(30_000, 500 * 2 ** failures), signal);
        }
      };
      const stopped = Promise.resolve(retiring.get(slot.slotId)).then(async () => {
        if (signal.aborted) return;
        // Use the same lock in the SharedWorker and in fallback tabs, including during app updates.
        if (locks) await locks.request('mediamanager.library.socket:' + slot.slotId, { signal }, run);
        else await run();
      }).catch(() => undefined);
      active.set(slot.slotId, { slot, abort, stopped });
    }
  }

  return {
    replace,
    reconnect(slotId: string) {
      if (!active.has(slotId)) return;
      const slots = Array.from(active.values(), connection => connection.slot);
      remove(slotId);
      replace(slots);
    },
    isConnected: (slotId: string) => connected.has(slotId),
    close() {
      replace([]);
      return Promise.all(retiring.values());
    },
  };
}
