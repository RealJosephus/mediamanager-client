import type { LibraryRealtimeNotice } from '@mediamanager/app-state/realtime-sockets';
export { createRealtimeSockets } from '@mediamanager/app-state/realtime-sockets';
import type { RealtimeSlot } from '@mediamanager/app-state/library';
export type { LibraryRealtimeNotice, RealtimeSlot };

export const realtimeChannelName = 'mediamanager.library.realtime-events';
type Interest = { slotId: string; topic: string };
export type RealtimeRelay = LibraryRealtimeNotice | { type: 'probe'; slotId: string } | { type: 'retire'; slotId: string }
  | { type: 'admin-probe' } | { type: 'admin-topics'; owner: string; interests: Interest[] };

// A lock may belong to a different tab or an older shared worker. Exchange
// interests only. The lock owner always supplies the authenticated endpoint
// and the source's allowed start/stop frames from its own session.
export function adminTopicRelay(channel: BroadcastChannel | undefined, apply: (slots: readonly RealtimeSlot[]) => void) {
  const owner = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let local: readonly RealtimeSlot[] = [], published: Interest[] = [];
  const other = new Map<string, { expires: number; interests: Interest[] }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const announce = () => channel?.postMessage({ type: 'admin-topics', owner, interests: published });
  function reconcile() {
    const topics = new Map<string, Set<string>>();
    for (const peer of other.values()) for (const { slotId, topic } of peer.interests) {
      const selected = topics.get(slotId) ?? new Set<string>();
      selected.add(topic);
      topics.set(slotId, selected);
    }
    apply(local.map(slot => {
      const remote = topics.get(slot.slotId);
      return remote && slot.adminFeeds ? { ...slot, adminTopics: [...slot.adminTopics ?? [], ...remote] } : slot;
    }));
    if (channel && (published.length || other.size)) {
      timer ??= setInterval(() => {
        if (published.length) announce();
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
    receive(data: Extract<RealtimeRelay, { type: 'admin-topics' | 'admin-probe' }>) {
      if (data.type === 'admin-probe') {
        if (published.length) announce();
        return;
      }
      if (typeof data.owner !== 'string' || data.owner === owner || data.owner.length > 64 ||
          !Array.isArray(data.interests) || data.interests.length > 64 || !local.length) return;
      const interests = data.interests.filter(row => typeof row?.slotId === 'string' && row.slotId.length <= 256 &&
        typeof row.topic === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(row.topic));
      if (!interests.length) other.delete(data.owner);
      else if (other.has(data.owner) || other.size < 128) other.set(data.owner, { expires: Date.now() + 45_000, interests });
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
  | { type: 'claim' | 'release'; slotId: string }
  | { type: 'ping'; sequence: number }
  | { type: 'close' };
export type GroupClaim = { type: 'claim'; slotId: string; granted: boolean };
export type WorkerReply = LibraryRealtimeNotice | GroupClaim | { type: 'ready' } | { type: 'pong'; sequence: number };
