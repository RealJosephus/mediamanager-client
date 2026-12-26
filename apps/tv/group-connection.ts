import { AppState } from 'react-native';
import { openSharedSockets } from '@mediamanager/app-state/realtime-sockets';
import { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
const pools = new WeakMap<Hub, ReturnType<typeof socketPool>>();

function socketPool(hub: Hub) {
  const rooms = new Set<SyncPlayRoom>();
  const claimed = new Set<string>();
  const sockets = openSharedSockets(hub, notice => { for (const room of rooms) room.notice(notice); });
  let subscription: ReturnType<typeof AppState.addEventListener> | undefined;
  const reconcile = () => {
    const active = !AppState.currentState || AppState.currentState === 'active';
    const ids = new Set(Array.from(rooms, room => room.slotId));
    sockets.replace(active ? hub.realtimeSlots().filter(slot => ids.has(slot.slotId)) : []);
  };
  return (slotId: string) => {
    const room = new SyncPlayRoom(slotId, hub, async () => {
      if (claimed.has(slotId)) throw new Error('group-in-use');
      claimed.add(slotId);
      return () => { claimed.delete(slotId); };
    });
    const connected = sockets.isConnected(slotId);
    rooms.add(room);
    subscription ??= AppState.addEventListener('change', state => {
      if (state !== 'active') for (const room of rooms) void room.disconnect(true);
      reconcile();
    });
    reconcile();
    if (connected && sockets.isConnected(slotId)) room.notice({ type: 'connected', slotId });
    return { room, close() {
      void room.close().finally(() => {
        rooms.delete(room);
        reconcile();
        if (!rooms.size) { subscription?.remove(); subscription = undefined; }
      });
    } };
  };
}

export function openTvGroup(hub: Hub, slotId: string) {
  let open = pools.get(hub);
  if (!open) { open = socketPool(hub); pools.set(hub, open); }
  return open(slotId);
}
