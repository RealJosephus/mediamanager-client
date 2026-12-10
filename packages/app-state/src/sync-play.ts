import type { SourceSyncGroup, SyncAction, SyncEvent, SyncQueueEntry, SyncRepeat } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';
import type { LibraryRealtimeNotice } from './realtime-sockets.ts';
import { GroupPlayback } from './sync-player.ts';
export { GroupPlayback, type SyncPlayer } from './sync-player.ts';

type Hub = ReturnType<typeof createLibraryHub>;
export type SyncApi = Pick<Hub, 'listSyncGroups' | 'getSyncGroup' | 'createSyncGroup' | 'joinSyncGroup'
  | 'leaveSyncGroup' | 'syncClock' | 'sendSyncAction'> & {
  decodeSyncEvent(slotId: string, message: unknown): SyncEvent | undefined | Promise<SyncEvent | undefined>;
};
type GroupError = 'missing' | 'denied' | 'not-member' | 'group-in-use' | 'request' | 'playback';
export interface SyncRoomState {
  connected: boolean;
  pending: boolean;
  group?: SourceSyncGroup;
  rejoinId?: string;
  error?: GroupError;
  entries: readonly SyncQueueEntry[];
  currentId?: string;
  playback?: GroupPlayback;
  repeat: SyncRepeat;
  shuffled: boolean;
  ignoreWait: boolean;
}

const empty: SyncRoomState = { connected: false, pending: false, entries: [], repeat: 'none', shuffled: false, ignoreWait: false };
const errorCode = (reason: unknown): GroupError => reason instanceof Error && ['forbidden', 'unauthorized'].includes(reason.message)
  ? 'denied' : reason instanceof Error && reason.message === 'group-in-use' ? 'group-in-use' : 'request';

/** One local participant, bound to a single authenticated connection slot. */
export class SyncPlayRoom {
  readonly slotId: string;
  readonly #api: SyncApi;
  readonly #claim: () => Promise<() => void>;
  readonly #listeners = new Set<() => void>();
  #state = empty;
  #epoch = 0;
  #sequence = 0;
  #closed = false;
  #http = Promise.resolve();
  #frames = Promise.resolve();
  #clockOffset = 0;
  #ping = 0;
  #issued = false;
  #leaving = false;
  #expect?: { id?: string };
  #release?: () => void;
  #ack?: ReturnType<typeof setTimeout>;
  #clockTimer?: ReturnType<typeof setInterval>;
  #stopTimer?: ReturnType<typeof setTimeout>;
  #lastCommand = -Infinity;
  #rosterRevision = 0;

  constructor(slotId: string, api: SyncApi, claim: () => Promise<() => void>) {
    this.slotId = slotId;
    this.#api = api;
    this.#claim = claim;
  }
  snapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  #set(changes: Partial<SyncRoomState>) {
    this.#state = { ...this.#state, ...changes };
    for (const listener of this.#listeners) listener();
  }
  #enqueue<T>(work: () => Promise<T>) {
    const task = this.#http.then(work);
    this.#http = task.then(() => {}, () => {});
    return task;
  }
  #current(epoch: number) { return !this.#closed && this.#epoch === epoch; }
  #serverNow = () => Date.now() + this.#clockOffset;

  async #calibrate(epoch: number) {
    const start = Date.now();
    const clock = await this.#api.syncClock(this.slotId);
    const finish = Date.now();
    if (!this.#current(epoch)) return;
    this.#clockOffset = (clock.receivedMs - start + clock.sentMs - finish) / 2;
    this.#ping = Math.max(0, finish - start - (clock.sentMs - clock.receivedMs));
    if (this.#state.group) await this.request({ type: 'ping', milliseconds: this.#ping });
  }

  list() { return this.#api.listSyncGroups(this.slotId); }
  create(name: string) { return this.#enter(undefined, name); }
  join(id: string) { return this.#enter(id); }
  async #enter(id?: string, name?: string) {
    if (this.#closed || !this.#state.connected || this.#state.group || this.#state.pending) return;
    const epoch = ++this.#epoch;
    this.#set({ pending: true, error: undefined });
    try {
      const release = await this.#claim();
      if (!this.#current(epoch)) { release(); return; }
      this.#release = release;
      await this.#calibrate(epoch);
      if (!this.#current(epoch)) return;
      await this.#enqueue(async () => {
        if (!this.#current(epoch)) return;
        this.#expect = { id };
        this.#issued = true;
        if (id) await this.#api.joinSyncGroup(this.slotId, id);
        else {
          const created = await this.#api.createSyncGroup(this.slotId, name!);
          if (this.#current(epoch) && this.#expect) this.#expect.id = created.groupId;
          else if (!this.#closed && !this.#state.connected && !this.#state.rejoinId) this.#set({ rejoinId: created.groupId });
        }
      });
      if (this.#current(epoch) && this.#expect) {
        // A successful HTTP status can precede a socket rejection. Only a joined event grants control.
        this.#ack = setTimeout(() => { void this.#reset(true, 'request').catch(() => {}); }, 10000);
      }
    } catch (reason) {
      if (this.#current(epoch)) {
        const error = errorCode(reason);
        await this.#reset(this.#issued && error !== 'denied', error).catch(() => {});
      }
    }
  }

  request(action: SyncAction, playback?: GroupPlayback) {
    const epoch = this.#epoch;
    return this.#enqueue(async () => {
      if (!this.#current(epoch) || !this.#state.group || this.#state.pending || !this.#state.connected ||
        playback && this.#state.playback !== playback) return;
      if ((action.type === 'next' || action.type === 'previous') && action.queueId !== this.#state.currentId) return;
      try {
        await this.#api.sendSyncAction(this.slotId, action);
        if (action.type === 'ignoreWait' && this.#current(epoch) && this.#state.group) this.#set({ ignoreWait: action.enabled });
      }
      catch (reason) {
        if (this.#current(epoch)) {
          const error = errorCode(reason);
          if (error === 'denied') void this.#reset(true, error).catch(() => {});
          else this.#set({ error });
        }
        throw reason;
      }
    });
  }

  notice = (notice: LibraryRealtimeNotice) => {
    if (this.#closed || notice.slotId !== this.slotId) return;
    if (notice.type === 'connected') { this.#set({ connected: true }); return; }
    if (notice.type === 'disconnected') {
      void this.disconnect(notice.detaching);
      return;
    }
    if (notice.type !== 'group-frame' || !this.#issued || !this.#state.connected) return;
    const epoch = this.#epoch;
    // A create response identifies the new group. Buffer early socket frames until we can
    // distinguish its membership confirmation from a late notification for this account.
    const creating = this.#expect && !this.#expect.id ? this.#http : undefined;
    this.#frames = this.#frames.then(async () => {
      if (creating) await creating;
      if (!this.#current(epoch)) return;
      const event = await this.#api.decodeSyncEvent(this.slotId, notice.message);
      if (event && this.#current(epoch) && (!this.#leaving || event.type === 'left' || event.type === 'error')) this.#event(event);
    }).catch(() => { if (this.#current(epoch)) this.#set({ error: 'request' }); });
  };

  #event(event: SyncEvent) {
    const group = this.#state.group;
    if (event.type === 'joined') {
      if (!this.#expect || this.#expect.id && this.#expect.id !== event.group.groupId) return;
      this.#expect = undefined;
      clearTimeout(this.#ack);
      this.#set({ pending: false, group: event.group, rejoinId: undefined, error: undefined });
      void this.request({ type: 'ping', milliseconds: this.#ping }).catch(() => {});
      const epoch = this.#epoch;
      this.#clockTimer = setInterval(() => { void this.#calibrate(epoch).catch(() => {}); }, 60000);
      return;
    }
    if (event.type === 'error') {
      if (event.groupId && event.groupId !== (group?.groupId ?? this.#expect?.id)) return;
      if (group || this.#expect) void this.#reset(false, event.reason);
      return;
    }
    if (!group || event.groupId !== group.groupId) return;
    switch (event.type) {
      case 'left': void this.#reset(false); break;
      case 'participants': {
        const revision = ++this.#rosterRevision, epoch = this.#epoch;
        // Two sessions may have the same display name. Read the server's deduplicated roster.
        void this.#api.getSyncGroup(this.slotId, group.groupId).then(updated => {
          if (this.#current(epoch) && revision === this.#rosterRevision && this.#state.group)
            this.#set({ group: { ...this.#state.group, participants: updated.participants } });
        }).catch(() => {});
        break;
      }
      case 'state': this.#set({ group: { ...group, state: event.state } }); break;
      case 'queue': {
        const queue = { entries: event.entries, currentId: event.currentId, repeat: event.repeat, shuffled: event.shuffled };
        if (!event.prepare && (this.#state.currentId === event.currentId || !this.#state.playback && group.state === 'idle')) {
          this.#set(queue); return;
        }
        clearTimeout(this.#stopTimer);
        this.#state.playback?.close();
        const entry = event.entries.find(row => row.queueId === event.currentId);
        let playback: GroupPlayback | undefined;
        if (entry) {
          playback = new GroupPlayback(entry, event.position, ++this.#sequence, this.#serverNow,
            action => this.request(action, playback), () => this.#ended(entry), () => {
              if (this.#state.playback === playback) void this.#reset(true, 'playback').catch(() => {});
            });
        }
        this.#set({ ...queue, playback, group: event.prepare && entry ? { ...group, state: 'waiting' } : group });
        break;
      }
      case 'command': {
        if (event.emittedAtMs < this.#lastCommand || event.queueId && event.queueId !== this.#state.currentId) return;
        this.#lastCommand = event.emittedAtMs;
        clearTimeout(this.#stopTimer);
        if (event.operation !== 'stop') { this.#state.playback?.command(event); return; }
        const stop = () => {
          this.#state.playback?.close();
          this.#set({ playback: undefined, group: { ...this.#state.group!, state: 'idle' } });
        };
        const wait = event.atMs - this.#serverNow();
        if (wait > 0) this.#stopTimer = setTimeout(stop, wait);
        else stop();
        break;
      }
    }
  }

  #ended(entry: SyncQueueEntry) {
    const { entries, repeat, playback } = this.#state;
    if (playback?.entry !== entry) return;
    const index = entries.findIndex(item => item.queueId === entry.queueId);
    // Both decoders can reach EOF together. Select the same occurrence even if the other member
    // has already advanced the group while this request was in flight.
    const next = repeat === 'one' ? entry : entries[index + 1] ?? (repeat === 'all' ? entries[0] : undefined);
    void this.request(next ? { type: 'select', queueId: next.queueId } : { type: 'stop' }, playback).catch(() => {});
  }

  async #reset(leave: boolean, error?: GroupError, rejoinId?: string, connected = this.#state.connected) {
    const shouldLeave = leave && this.#issued && !this.#leaving;
    const release = this.#release;
    const epoch = ++this.#epoch;
    this.#frames = Promise.resolve();
    clearTimeout(this.#ack);
    clearTimeout(this.#stopTimer);
    clearInterval(this.#clockTimer);
    this.#state.playback?.close();
    this.#expect = undefined;
    this.#release = undefined;
    this.#issued = false;
    this.#leaving = false;
    this.#lastCommand = -Infinity;
    this.#set({ ...empty, connected, rejoinId, error, group: undefined, playback: undefined, currentId: undefined, pending: shouldLeave });
    try {
      if (shouldLeave) await this.#enqueue(() => this.#api.leaveSyncGroup(this.slotId));
      else await this.#http;
    } finally {
      release?.();
      if (this.#current(epoch) && shouldLeave) this.#set({ pending: false });
    }
  }

  async leave() {
    if (!this.#state.group || this.#state.pending) return;
    const epoch = this.#epoch;
    this.#set({ pending: true });
    try {
      await this.#enqueue(async () => {
        if (!this.#current(epoch)) return;
        this.#leaving = true;
        await this.#api.leaveSyncGroup(this.slotId);
      });
      if (this.#current(epoch)) await this.#reset(false);
    } catch (reason) {
      // Retain ownership on a rejected leave. The participant can retry without racing another tab.
      if (this.#current(epoch)) {
        const error = errorCode(reason);
        if (error === 'denied') await this.#reset(false, error);
        else { this.#leaving = false; this.#set({ pending: false, error }); }
      }
    }
  }
  disconnect(detaching = false) {
    const id = this.#state.group?.groupId ?? this.#expect?.id ?? this.#state.rejoinId;
    return this.#reset(detaching || !!this.#expect, undefined, id, false).catch(() => {});
  }
  close() {
    this.#closed = true;
    this.#listeners.clear();
    return this.#reset(true).catch(() => {});
  }
}
