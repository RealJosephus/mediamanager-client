import {
  createRealtimeSockets, realtimeChannelName, type LibraryRealtimeNotice, type RealtimeRequest, type RealtimeSlot,
} from './library-realtime-sockets';

const relay = navigator.locks && typeof BroadcastChannel === 'function' ? new BroadcastChannel(realtimeChannelName) : undefined;
const owners = new Map<MessagePort, readonly RealtimeSlot[]>();
function notify(notice: LibraryRealtimeNotice) {
  for (const [port, slots] of owners) {
    if (slots.some(slot => slot.slotId === notice.slotId)) port.postMessage(notice);
  }
}
const sockets = createRealtimeSockets(notice => { notify(notice); relay?.postMessage(notice); }, navigator.locks);
if (relay) relay.onmessage = ({ data }: MessageEvent<LibraryRealtimeNotice>) => notify(data);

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
      owners.set(port, data.slots);
      reconcile();
    }
  };
  port.postMessage({ type: 'ready' });
});
