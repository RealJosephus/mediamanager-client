import { socketLocks } from './realtime-locks';
import {
  createTransportPool, realtimeChannelName, type LibraryRealtimeNotice, type RealtimeRelay, type RealtimeRequest, type RealtimeSlot,
} from './library-realtime-sockets';

const locks = socketLocks(id => { sockets.reconnect(id); });
const relay = locks && typeof BroadcastChannel === 'function' ? new BroadcastChannel(realtimeChannelName) : undefined;
const owners = new Map<MessagePort, readonly RealtimeSlot[]>();
const groupOwners = new Map<string, MessagePort>();
const receivers = new Map<string, () => void>();
function notify(notice: LibraryRealtimeNotice) {
  for (const [port, slots] of owners) {
    if (slots.some(slot => slot.slotId === notice.slotId)) port.postMessage(notice);
  }
}
const sockets = createTransportPool(notice => { notify(notice); relay?.postMessage(notice); }, locks, relay);
if (relay) relay.onmessage = ({ data }: MessageEvent<RealtimeRelay>) => {
  if (data.type === 'admin-topics' || data.type === 'admin-probe') sockets.receive(data);
  else if (data.type === 'retire') sockets.reconnect(data.slotId);
  else if (data.type === 'probe') {
    if (sockets.isConnected(data.slotId)) relay.postMessage({ type: 'connected', slotId: data.slotId });
  } else if (['connected', 'disconnected', 'catalog', 'user-state', 'configuration-changed', 'admin-update',
    'recordings-changed', 'access-review', 'playback-settings', 'group-frame'].includes(data.type)) notify(data);
};

function reconcile() {
  sockets.replace([...owners.values()].flat());
}

self.addEventListener('connect', event => {
  const [connection] = (event as MessageEvent).ports;
  if (!connection) return;
  const port = connection;
  let lease: ReturnType<typeof setTimeout>;
  let stopped = false;
  function release(slotId: string) {
    groupOwners.delete(slotId);
    receivers.get(slotId)?.();
    receivers.delete(slotId);
  }
  function abandon(slotId: string) {
    release(slotId);
    // A vanished or revoked participant may be unable to confirm Leave.
    // Retire its server session even while other tabs keep the slot open.
    sockets.reconnect(slotId);
    relay?.postMessage({ type: 'retire', slotId });
  }
  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(lease);
    if (owners.delete(port)) reconcile();
    for (const [slotId, owner] of groupOwners) if (owner === port) abandon(slotId);
    port.close();
  }
  function renewLease() {
    clearTimeout(lease);
    lease = setTimeout(close, 150_000);
  }
  renewLease();
  port.addEventListener('close', close);
  port.onmessageerror = close;
  port.onmessage = ({ data }: MessageEvent<RealtimeRequest>) => {
    if (stopped) return;
    if (data.type === 'close') { close(); return; }
    renewLease();
    if (data.type === 'ping') {
      port.postMessage({ type: 'pong', sequence: data.sequence });
    } else if (data.type === 'slots') {
      const previous = owners.get(port);
      owners.set(port, data.slots);
      reconcile();
      for (const old of previous ?? []) {
        if (groupOwners.get(old.slotId) === port && !data.slots.some(slot =>
          slot.slotId === old.slotId && slot.url === old.url &&
          (receivers.has(old.slotId) ? slot.deviceMessageTypes : slot.syncMessageTypes)?.length)) abandon(old.slotId);
      }
      for (const slot of data.slots) if (!previous?.some(entry => entry.slotId === slot.slotId)) {
        if (sockets.isConnected(slot.slotId)) port.postMessage({ type: 'connected', slotId: slot.slotId });
        else relay?.postMessage({ type: 'probe', slotId: slot.slotId });
      }
    } else if (data.type === 'claim') {
      const granted = !groupOwners.has(data.slotId) && owners.get(port)?.some(slot => slot.slotId === data.slotId &&
        (data.receiver ? slot.deviceMessageTypes : slot.syncMessageTypes)?.length);
      if (granted) groupOwners.set(data.slotId, port);
      port.postMessage({ type: 'claim', slotId: data.slotId, granted: !!granted });
      if (granted && data.receiver) {
        const slotId = data.slotId;
        receivers.set(slotId, sockets.listen(slotId, signal => port.postMessage({ type: 'receiver', slotId, signal })));
      }
    } else if (data.type === 'release' && groupOwners.get(data.slotId) === port) {
      release(data.slotId);
    }
  };
  port.postMessage({ type: 'ready' });
});
