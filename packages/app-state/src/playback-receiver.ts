import type { SourceDeviceCommand } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';
import { createRealtimeSockets } from './realtime-sockets.ts';

type ReceiverSource = Pick<ReturnType<typeof createLibraryHub>, 'realtimeSlots' | 'setPlaybackReceiver' | 'decodeDeviceCommand'>;
export type ReceiverState = 'connecting' | 'listening' | 'disconnected' | 'registration-failed' | 'command-failed';

const transitions = new WeakMap<ReceiverSource, Map<string, Promise<void>>>();

// Serialize capability announcements across reconnection, backgrounding and
// rapid dismissal/re-entry. A late unregister must not silence a new receiver.
function announce(source: ReceiverSource, slot: string, enabled: boolean) {
  let pending = transitions.get(source);
  if (!pending) transitions.set(source, pending = new Map());
  const request = (pending.get(slot) ?? Promise.resolve()).then(() => source.setPlaybackReceiver(slot, enabled));
  const settled = request.catch(() => {});
  pending.set(slot, settled);
  void settled.then(() => { if (pending.get(slot) === settled) pending.delete(slot); });
  return request;
}

export function openPlaybackReceiver(source: ReceiverSource, slot: string, state: (value: ReceiverState) => void,
  deliver: (command: SourceDeviceCommand, active: () => boolean) => Promise<void>) {
  let active = false, closed = false, ready = false, announced = false;
  let generation = 0, queued = 0;
  let pending = Promise.resolve();
  let retire = Promise.resolve();
  function reset() {
    generation++;
    ready = false;
    if (announced) retire = announce(source, slot, false).catch(() => {});
    announced = false;
  }
  const sockets = createRealtimeSockets(notice => {
    if (!active || notice.slotId !== slot || closed) return;
    if (notice.type === 'disconnected') {
      reset();
      state('disconnected');
    } else if (notice.type === 'connected') {
      const session = ++generation;
      announced = true;
      void announce(source, slot, true).then(() => {
        if (generation !== session) return;
        ready = true;
        state('listening');
      }, () => {
        if (generation !== session) return;
        reset();
        state('registration-failed');
        sockets.replace([]);
      });
    }
  }, undefined, (id, message) => {
    if (!ready || slot !== id || queued >= 32) return;
    const session = generation;
    const current = () => ready && session === generation && active && !closed;
    queued++;
    pending = pending.then(async () => {
      if (!current()) return;
      const command = await source.decodeDeviceCommand(id, message);
      if (command && current()) {
        await deliver(command, current);
        if (current()) state('listening');
      }
    }).catch(() => { if (current()) state('command-failed'); }).finally(() => { queued--; });
  });

  function enable(value: boolean) {
    if (closed) return;
    active = value;
    if (!active) {
      reset();
      sockets.replace([]);
      state('disconnected');
      return;
    }
    const connection = source.realtimeSlots().find(item => item.slotId === slot && item.deviceMessageTypes?.length);
    if (!connection) { state('registration-failed'); return; }
    if (!ready) state('connecting');
    sockets.replace([connection]);
  }
  return {
    enable,
    async close() {
      closed = true;
      reset();
      await Promise.all([sockets.close(), retire, pending]);
    },
  };
}
