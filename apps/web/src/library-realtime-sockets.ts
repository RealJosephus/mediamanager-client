import { createRealtimeSockets, type LibraryRealtimeNotice } from '@mediamanager/app-state/realtime-sockets';
export { createRealtimeSockets };
import type { RealtimeSlot } from '@mediamanager/app-state/library';
export type { LibraryRealtimeNotice, RealtimeSlot };

export const realtimeChannelName = 'mediamanager.library.realtime-events';
type Interest = { slotId: string; topic: string };
export type ReceiverSignal = { event: 'connected' | 'disconnected' | 'revoked' }
  | { event: 'command'; message: unknown };
export type ReceiverListener = (signal: ReceiverSignal) => void;
export type RealtimeRelay = LibraryRealtimeNotice | { type: 'probe'; slotId: string } | { type: 'retire'; slotId: string }
  | { type: 'admin-probe' } | { type: 'admin-topics'; owner: string; interests: Interest[]; receivers?: string[] };

// A receiver must own the socket locally. Only share interests with other
// transports. Never broadcast a device command or an authenticated endpoint.
export function createTransportPool(notify: (notice: LibraryRealtimeNotice) => void,
  locks?: Parameters<typeof createRealtimeSockets>[1], channel?: BroadcastChannel,
  connect?: Parameters<typeof createRealtimeSockets>[3]) {
  const receivers = new Map<string, ReceiverListener>();
  const sockets = createRealtimeSockets(notice => {
    if (notice.type === 'connected' || notice.type === 'disconnected') receivers.get(notice.slotId)?.({ event: notice.type });
    notify(notice);
  }, locks, (id, message) => receivers.get(id)?.({ event: 'command', message }), connect);
  const owner = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let local: readonly RealtimeSlot[] = [], published: Interest[] = [];
  const other = new Map<string, { expires: number; interests: Interest[]; receivers: string[] }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const announce = () => channel?.postMessage({ type: 'admin-topics', owner, interests: published, receivers: [...receivers.keys()] });
  function reconcile() {
    const claimed = new Set([...other.values()].flatMap(peer => peer.receivers));
    const topics = new Map<string, Set<string>>();
    for (const peer of other.values()) for (const { slotId, topic } of peer.interests) {
      const selected = topics.get(slotId) ?? new Set<string>();
      selected.add(topic);
      topics.set(slotId, selected);
    }
    // Drop even a pending lock request when a peer is receiving. The same
    // Web Lock / IndexedDB owner still serializes close before the handoff.
    sockets.replace(local.filter(slot => receivers.has(slot.slotId) || !claimed.has(slot.slotId)).map(slot => {
      const remote = topics.get(slot.slotId);
      return remote && slot.adminFeeds ? { ...slot, adminTopics: [...slot.adminTopics ?? [], ...remote] } : slot;
    }));
    if (channel && (published.length || receivers.size || other.size)) {
      timer ??= setInterval(() => {
        if (published.length || receivers.size) announce();
        let expired = false;
        for (const [id, peer] of other) if (peer.expires <= Date.now()) {
          other.delete(id);
          expired = true;
        }
        if (expired) reconcile();
      }, 15_000);
    } else { clearInterval(timer); timer = undefined; }
  }
  return {
    ...sockets,
    listen(slotId: string, receive: ReceiverListener) {
      if (receivers.has(slotId)) throw Error('group-in-use');
      receivers.set(slotId, receive);
      announce();
      reconcile();
      if (sockets.isConnected(slotId)) receive({ event: 'connected' });
      return () => {
        if (receivers.get(slotId) !== receive) return;
        receivers.delete(slotId);
        announce();
        reconcile();
      };
    },
    close() {
      const active = receivers.size || published.length;
      receivers.clear(); other.clear(); published = []; local = [];
      clearInterval(timer);
      if (active) announce();
      return sockets.close();
    },
    receive(data: Extract<RealtimeRelay, { type: 'admin-topics' | 'admin-probe' }>) {
      if (data.type === 'admin-probe') {
        if (published.length || receivers.size) announce();
        return;
      }
      if (typeof data.owner !== 'string' || data.owner === owner || data.owner.length > 64 ||
          !Array.isArray(data.interests) || data.interests.length > 64 || !local.length) return;
      const interests = data.interests.filter(row => typeof row?.slotId === 'string' && row.slotId.length <= 256 &&
        typeof row.topic === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(row.topic));
      const ids = Array.isArray(data.receivers) && data.receivers.length <= 64
        ? data.receivers.filter(id => typeof id === 'string' && id.length <= 256) : [];
      if (!interests.length && !ids.length) other.delete(data.owner);
      else if (other.has(data.owner) || other.size < 128) other.set(data.owner, { expires: Date.now() + 45_000, interests, receivers: ids });
      reconcile();
    },
    replace(slots: readonly RealtimeSlot[]) {
      const previous = published;
      const joined = slots.some(slot => !local.some(prior => prior.slotId === slot.slotId));
      local = slots;
      if (!slots.length) other.clear();
      published = slots.flatMap(slot => (slot.adminTopics ?? []).filter(topic => Object.hasOwn(slot.adminFeeds ?? {}, topic))
        .map(topic => ({ slotId: slot.slotId, topic })));
      if (joined) channel?.postMessage({ type: 'admin-probe' });
      if (previous.length || published.length) announce();
      reconcile();
    },
  };
}
export type RealtimeRequest =
  | { type: 'slots'; slots: readonly RealtimeSlot[] }
  | { type: 'claim' | 'release'; slotId: string; receiver?: boolean }
  | { type: 'ping'; sequence: number }
  | { type: 'close' };
export type GroupClaim = { type: 'claim'; slotId: string; granted: boolean };
export type WorkerReply = LibraryRealtimeNotice | GroupClaim | { type: 'ready' } | { type: 'pong'; sequence: number }
  | { type: 'receiver'; slotId: string; signal: ReceiverSignal };
