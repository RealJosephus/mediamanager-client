import type { RealtimeSlot } from './library.ts';

export type LibraryRealtimeNotice =
  | { slotId: string; type: 'catalog' | 'user-state' | 'configuration-changed' | 'recordings-changed' | 'connected' }
  | { slotId: string; type: 'access-review' | 'playback-settings' }
  | { slotId: string; type: 'disconnected'; detaching?: boolean }
  | { slotId: string; type: 'admin-update'; topic: string }
  | { slotId: string; type: 'group-frame'; message: unknown };

type DeviceListener = (slotId: string, message: unknown) => void;

export type RealtimeSocket = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'addEventListener'>;
type SocketFactory = (url: string) => RealtimeSocket;
let nativeSocket: SocketFactory | undefined;

/** Installed by the native host before opening its first shared library. */
export function setRealtimeSocketFactory(factory?: SocketFactory) {
  nativeSocket = factory;
}

type Feed = NonNullable<RealtimeSlot['adminFeeds']>[string];

// Combine page interests across owners of the same authenticated socket.
// The most recent slot supplies both the subscription vocabulary and grants.
export function mergeRealtimeSlots(slots: readonly RealtimeSlot[]) {
  const byId = new Map<string, RealtimeSlot>();
  for (const slot of slots) {
    const previous = byId.get(slot.slotId);
    if (previous?.url === slot.url && previous.adminTopics?.length) {
      const adminTopics = [...new Set([...previous.adminTopics, ...slot.adminTopics ?? []])];
      byId.set(slot.slotId, { ...slot, adminTopics });
    } else byId.set(slot.slotId, slot);
  }
  return byId;
}

function subscriptions(slot: RealtimeSlot) {
  const admitted = new Map<string, Feed>();
  const feeds = slot.adminFeeds;
  if (!feeds || !Array.isArray(slot.adminTopics)) return admitted;
  for (const key of slot.adminTopics) {
    if (typeof key !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(key) || !Object.hasOwn(feeds, key)) continue;
    const feed = feeds[key];
    if (!feed || typeof feed.event !== 'string' || !feed.event || feed.event.length > 128 ||
        feed.additionalEvents !== undefined && (!Array.isArray(feed.additionalEvents) || feed.additionalEvents.length > 15 ||
          feed.additionalEvents.some(event => typeof event !== 'string' || !event || event.length > 128))) continue;
    if ((feed.start !== undefined || feed.stop !== undefined) &&
        (typeof feed.start !== 'string' || typeof feed.stop !== 'string' || !feed.start || !feed.stop ||
          feed.start.length > 4096 || feed.stop.length > 4096)) continue;
    admitted.set(key, feed);
    if (admitted.size === 16) break;
  }
  return admitted;
}

function subscriptionFrames(topics: ReadonlyMap<string, Feed>) {
  const frames = new Map<string, { start: string; stop: string }>();
  for (const { start, stop } of topics.values()) {
    if (start && stop) frames.set(JSON.stringify([start, stop]), { start, stop });
  }
  return frames;
}

function openSocket(connect: SocketFactory, current: () => RealtimeSlot, signal: AbortSignal, notify: (notice: LibraryRealtimeNotice) => void,
  onChange: (sync?: () => void) => void, receive?: DeviceListener): Promise<number> {
  return new Promise(resolve => {
    const slot = current();
    let socket: RealtimeSocket;
    try { socket = connect(slot.url); } catch { resolve(0); return; }
    let openedAt: number | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stop = () => socket.close();
    let subscribed = new Map<string, Feed>();
    function sync() {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
      const next = subscriptions(current());
      try {
        // Distinct views can rely on the same wire subscription and listen
        // for different unsolicited messages on that connection.
        const previous = subscriptionFrames(subscribed), following = subscriptionFrames(next);
        for (const [key, feed] of previous) if (!following.has(key)) socket.send(feed.stop);
        for (const [key, feed] of following) if (!previous.has(key)) socket.send(feed.start);
        subscribed = next;
      } catch { stop(); }
    }
    const timeout = setTimeout(stop, 12_000);
    signal.addEventListener('abort', stop, { once: true });

    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      if (signal.aborted) { stop(); return; }
      openedAt = performance.now();
      onChange(sync);
      sync();
      notify({ slotId: slot.slotId, type: 'connected' });
    });
    socket.addEventListener('close', event => {
      onChange();
      clearTimeout(timeout);
      clearInterval(heartbeat);
      signal.removeEventListener('abort', stop);
      if (openedAt !== undefined) {
        const codes = current().accessReviewCloseCodes;
        if (!signal.aborted && Array.isArray(codes) && codes.includes(event.code)) {
          // A revoked credential can prevent the next handshake entirely.
          notify({ slotId: slot.slotId, type: 'configuration-changed' });
        }
        notify({ slotId: slot.slotId, type: 'disconnected' });
      }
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
      let privateUpdate = false;
      for (const [topic, feed] of subscribed) if (feed.event === type || feed.additionalEvents?.includes(type)) {
        // The frame may contain private activity, device or account details.
        // A tab must fetch its own authorized representation.
        privateUpdate = true;
        notify({ slotId: slot.slotId, type: 'admin-update', topic });
      }
      if (privateUpdate) return;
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
        if (invalidation === 'catalog' || invalidation === 'user-state' || invalidation === 'configuration-changed'
          || invalidation === 'recordings-changed' || invalidation === 'playback-settings') notify({ slotId: slot.slotId, type: invalidation });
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

export function createRealtimeSockets(notify: (notice: LibraryRealtimeNotice) => void, locks?: SocketLocks,
  receive?: DeviceListener, connect: SocketFactory = nativeSocket ?? (url => new WebSocket(url))) {
  const connected = new Set<string>();
  const active = new Map<string, { slot: RealtimeSlot; abort: AbortController; stopped: Promise<void>;
    sync?: () => void; scheduleReview?: () => void }>();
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
    const byId = mergeRealtimeSlots(slots);
    for (const [id, connection] of active) {
      const next = byId.get(id), previous = connection.slot;
      if (!next || next.url !== previous.url || next.keepAlive?.requestType !== previous.keepAlive?.requestType
        || next.keepAlive?.reply !== previous.keepAlive?.reply || next.keepAlive?.timeoutField !== previous.keepAlive?.timeoutField) {
        remove(id);
      } else {
        connection.slot = next;
        if (previous.accessReviewIntervalMs !== next.accessReviewIntervalMs) connection.scheduleReview?.();
        connection.sync?.();
      }
    }
    for (const slot of byId.values()) {
      if (active.has(slot.slotId)) continue;
      const abort = new AbortController();
      const { signal } = abort;
      const run = async () => {
        let failures = 0;
        while (!signal.aborted) {
          const uptime = await openSocket(connect, () => active.get(slot.slotId)?.slot ?? slot, signal, notice => {
            if (notice.type === 'connected') connected.add(slot.slotId);
            if (notice.type === 'disconnected') connected.delete(slot.slotId);
            notify(notice);
          }, sync => {
            const current = active.get(slot.slotId);
            if (current?.abort === abort) current.sync = sync;
          }, receive);
          failures = uptime > 30_000 ? 0 : Math.min(failures + 1, 5);
          await retryDelay(Math.min(30_000, 500 * 2 ** failures), signal);
        }
      };
      // Only the lock holder owns the clock. Keep it across reconnects so a
      // rejected handshake cannot hide a silently revoked account forever.
      const subscribe = async () => {
        const owner = active.get(slot.slotId);
        if (owner?.abort !== abort || signal.aborted) return;
        let timer: ReturnType<typeof setInterval> | undefined;
        owner.scheduleReview = () => {
          clearInterval(timer);
          const ms = owner.slot.accessReviewIntervalMs;
          if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 30_000 || ms > 86_400_000) return;
          timer = setInterval(() => {
            if (!signal.aborted) notify({ type: 'access-review', slotId: slot.slotId });
          }, ms);
        };
        owner.scheduleReview();
        try { await run(); }
        finally {
          owner.scheduleReview = undefined;
          clearInterval(timer);
        }
      };
      const stopped = Promise.resolve(retiring.get(slot.slotId)).then(async () => {
        if (signal.aborted) return;
        // Use the same lock in the SharedWorker and in fallback tabs, including during app updates.
        if (locks) await locks.request('mediamanager.library.socket:' + slot.slotId, { signal }, subscribe);
        else await subscribe();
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
    settled: () => Promise.all(retiring.values()),
    close() {
      replace([]);
      return Promise.all(retiring.values());
    },
  };
}

type SlotAuthority = { realtimeSlots(): readonly RealtimeSlot[] };
type Subscriber = {
  slots: Map<string, RealtimeSlot>;
  connected: Set<string>;
  notify(notice: LibraryRealtimeNotice): void;
  receive?: DeviceListener;
};

// Native library surfaces can overlap while a previous screen is closing.
// Keep the socket and its retirement barrier attached to the authenticated
// library, even when the last subscriber is replaced in the same frame.
function sharedSockets(source: SlotAuthority) {
  const subscribers = new Set<Subscriber>();
  const sockets = createRealtimeSockets(notice => {
    const id = notice.slotId;
    for (const owner of [...subscribers]) {
      const slot = owner.slots.get(id);
      if (!slot) continue;
      if (notice.type === 'connected') {
        if (owner.connected.has(id)) continue;
        owner.connected.add(id);
      } else if (notice.type === 'disconnected') {
        if (!owner.connected.delete(id)) continue;
      } else if (notice.type !== 'access-review' && !owner.connected.has(id)) continue;
      if (notice.type === 'admin-update' && !slot.adminTopics?.includes(notice.topic)) continue;
      if (notice.type === 'group-frame' && !slot.syncMessageTypes?.length) continue;
      owner.notify(notice);
    }
  }, undefined, (id, message) => {
    // Exactly one foreground receiver may consume device commands.
    for (const owner of subscribers) if (owner.receive && owner.connected.has(id) && owner.slots.get(id)?.deviceMessageTypes?.length) {
      owner.receive(id, message);
      return;
    }
  });

  function reconcile() {
    const current = new Map(source.realtimeSlots().map(slot => [slot.slotId, slot]));
    const wanted: RealtimeSlot[] = [];
    for (const owner of subscribers) {
      for (const [id, request] of owner.slots) {
        const slot = current.get(id);
        if (!slot || slot.url !== request.url || (owner.receive && !slot.deviceMessageTypes?.length)) {
          owner.slots.delete(id);
          continue;
        }
        wanted.push({ ...slot, adminTopics: request.adminTopics });
      }
    }
    sockets.replace(wanted);
    for (const owner of [...subscribers]) {
      for (const id of owner.connected) if (!owner.slots.has(id) || !sockets.isConnected(id)) {
        owner.connected.delete(id);
        owner.notify({ type: 'disconnected', slotId: id, detaching: true });
      }
      for (const id of owner.slots.keys()) if (sockets.isConnected(id) && !owner.connected.has(id)) {
        owner.connected.add(id);
        owner.notify({ type: 'connected', slotId: id });
      }
    }
  }

  return (notify: Subscriber['notify'], receive?: DeviceListener) => {
    const owner: Subscriber = { slots: new Map(), connected: new Set(), notify, receive };
    function replace(slots: readonly RealtimeSlot[]) {
      owner.slots = mergeRealtimeSlots(slots);
      if (owner.slots.size) subscribers.add(owner);
      else { subscribers.delete(owner); owner.connected.clear(); }
      reconcile();
    }
    return {
      replace,
      isConnected: (id: string) => owner.connected.has(id),
      close() { replace([]); return sockets.settled(); },
    };
  };
}

const pools = new WeakMap<SlotAuthority, ReturnType<typeof sharedSockets>>();

export function openSharedSockets(source: SlotAuthority, notify: Subscriber['notify'], receive?: DeviceListener) {
  let open = pools.get(source);
  if (!open) { open = sharedSockets(source); pools.set(source, open); }
  return open(notify, receive);
}
