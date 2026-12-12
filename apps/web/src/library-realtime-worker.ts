import { socketLocks } from './realtime-locks';
import {
  createRealtimeSockets, realtimeChannelName, type LibraryRealtimeNotice, type RealtimeRelay, type RealtimeRequest, type RealtimeSlot,
} from './library-realtime-sockets';

const locks = socketLocks(id => { sockets.reconnect(id); });
const relay = locks && typeof BroadcastChannel === 'function' ? new BroadcastChannel(realtimeChannelName) : undefined;
const owners = new Map<MessagePort, readonly RealtimeSlot[]>();
const groupOwners = new Map<string, MessagePort>();
function notify(notice: LibraryRealtimeNotice) {
  for (const [port, slots] of owners) {
    if (slots.some(slot => slot.slotId === notice.slotId)) port.postMessage(notice);
  }
}
const sockets = createRealtimeSockets(notice => { notify(notice); relay?.postMessage(notice); }, locks);
if (relay) relay.onmessage = ({ data }: MessageEvent<RealtimeRelay>) => {
  if (data.type === 'retire') sockets.reconnect(data.slotId);
  else if (data.type === 'probe') {
    if (sockets.isConnected(data.slotId)) relay.postMessage({ type: 'connected', slotId: data.slotId });
  } else notify(data);
};

function reconcile() {
  sockets.replace([...owners.values()].flat());
}

self.addEventListener('connect', event => {
  const [connection] = (event as MessageEvent).ports;
  if (!connection) return;
  const port = connection;
  let lease: ReturnType<typeof setTimeout>;
  function close() {
    clearTimeout(lease);
    if (owners.delete(port)) reconcile();
    for (const [slotId, owner] of groupOwners) if (owner === port) {
      groupOwners.delete(slotId);
      // The participant vanished before confirming Leave. Other tabs can keep its socket
      // alive, so retire it to end the abandoned server session.
      sockets.reconnect(slotId);
      relay?.postMessage({ type: 'retire', slotId });
    }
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
    if (data.type === 'close') { close(); return; }
    renewLease();
    if (data.type === 'slots') {
      const previous = owners.get(port);
      owners.set(port, data.slots);
      reconcile();
      for (const slot of data.slots) if (!previous?.some(entry => entry.slotId === slot.slotId)) {
        if (sockets.isConnected(slot.slotId)) port.postMessage({ type: 'connected', slotId: slot.slotId });
        else relay?.postMessage({ type: 'probe', slotId: slot.slotId });
      }
    } else if (data.type === 'claim') {
      const granted = !groupOwners.has(data.slotId) && owners.get(port)?.some(slot => slot.slotId === data.slotId);
      if (granted) groupOwners.set(data.slotId, port);
      port.postMessage({ type: 'claim', slotId: data.slotId, granted: !!granted });
    } else if (data.type === 'release' && groupOwners.get(data.slotId) === port) {
      groupOwners.delete(data.slotId);
    }
  };
  port.postMessage({ type: 'ready' });
});
