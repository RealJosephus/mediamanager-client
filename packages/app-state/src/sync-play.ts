import type { SourceSyncGroup, SyncAction, SyncEvent, SyncQueueEntry, SyncRepeat } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';
import type { LibraryRealtimeNotice } from './realtime-sockets.ts';
import type { PlaybackFailure } from './video.ts';
import { GroupPlayback } from './sync-player.ts';
export { GroupPlayback, type SyncPlayer } from './sync-player.ts';

type Hub = ReturnType<typeof createLibraryHub>;
export type SyncApi = Pick<Hub, 'listSyncGroups' | 'getSyncGroup' | 'createSyncGroup' | 'joinSyncGroup'
  | 'leaveSyncGroup' | 'syncClock' | 'sendSyncAction'> & {
  decodeSyncEvent(slotId: string, message: unknown): SyncEvent | undefined | Promise<SyncEvent | undefined>;
};
type GroupError = 'missing' | 'denied' | 'not-member' | 'group-in-use' | 'request' | 'playback'
  | 'create-denied' | 'create-unconfirmed' | 'join-unconfirmed';
export interface SyncRoomState {
  connected: boolean;
  pending: boolean;
  listFailed?: boolean;
  awaiting?: SyncAction['type'];
  rejoinAvailable?: boolean;
  group?: SourceSyncGroup;
  rejoinId?: string;
  error?: GroupError;
  playbackProblem?: Extract<PlaybackFailure, string>;
  entries: readonly SyncQueueEntry[];
  currentId?: string;
  playback?: GroupPlayback;
  repeat: SyncRepeat;
  shuffled: boolean;
  ignoreWait: boolean;
}

const empty: SyncRoomState = { connected: false, pending: false, entries: [], repeat: 'none', shuffled: false, ignoreWait: false };
interface Confirmation {
  action: SyncAction;
  before: SyncRoomState;
  timer: ReturnType<typeof setTimeout>;
  observed?: boolean;
}
const errorCode = (reason: unknown): GroupError => reason instanceof Error && ['forbidden', 'unauthorized'].includes(reason.message)
  ? 'denied' : reason instanceof Error && reason.message === 'group-in-use' ? 'group-in-use' : 'request';

// A successful directory refresh cannot confirm a preceding create or join request.
function entryError(error: GroupError, creating: boolean): GroupError {
  if (creating && error === 'denied') return 'create-denied';
  return error === 'request' ? creating ? 'create-unconfirmed' : 'join-unconfirmed' : error;
}

function confirms(action: SyncAction, before: SyncRoomState, event: SyncEvent) {
  if (event.type === 'command') return action.type === event.operation;
  if (event.type === 'state') {
    return action.type === 'play' && event.state === 'playing' || action.type === 'pause' && event.state === 'paused'
      || action.type === 'stop' && event.state === 'idle';
  }
  if (event.type !== 'queue') return false;
  switch (action.type) {
    case 'repeat': return event.repeat === action.mode;
    case 'shuffle': return event.shuffled === action.enabled;
    case 'select': return event.currentId === action.queueId && event.prepare;
    case 'next': case 'previous': return event.prepare;
    case 'move': return event.entries[action.index]?.queueId === action.queueId;
    case 'remove': return !event.entries.some(item => item.queueId === action.queueId);
    case 'setQueue': {
      if (!event.prepare || event.entries.length !== action.itemIds.length ||
        event.entries.find(item => item.queueId === event.currentId)?.itemId !== action.itemIds[action.index]) return false;
      if (!event.shuffled) return event.entries[action.index]?.queueId === event.currentId &&
        event.entries.every((entry, index) => entry.itemId === action.itemIds[index]);
      const ids = new Map<string, number>();
      for (const id of action.itemIds) ids.set(id, (ids.get(id) ?? 0) + 1);
      for (const entry of event.entries) {
        const remaining = ids.get(entry.itemId);
        if (!remaining) return false;
        ids.set(entry.itemId, remaining - 1);
      }
      return true;
    }
    case 'append': {
      const known = new Set(before.entries.map(entry => entry.queueId));
      const ids = event.entries.filter(entry => !known.has(entry.queueId)).map(entry => entry.itemId);
      return action.itemIds.every(id => {
        const index = ids.indexOf(id);
        if (index < 0) return false;
        ids.splice(index, 1);
        return true;
      });
    }
    default: return false;
  }
}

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
  #expect?: { id?: string; creating?: boolean };
  #unconfirmedJoin?: string;
  #release?: () => void;
  #ack?: ReturnType<typeof setTimeout>;
  #clockTimer?: ReturnType<typeof setInterval>;
  #stopTimer?: ReturnType<typeof setTimeout>;
  #lastCommand = -Infinity;
  #groupRevision = 0;
  #directoryRevision = 0;
  #confirmation?: Confirmation;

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
    if (this.#state.error !== 'playback') this.#state.playbackProblem = undefined;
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

  async list() {
    const epoch = this.#epoch, revision = ++this.#directoryRevision;
    try {
      const list = await this.#api.listSyncGroups(this.slotId);
      const id = this.#state.rejoinId;
      if (this.#current(epoch) && revision === this.#directoryRevision && this.#state.connected && !this.#state.group) {
        const target = id ?? (this.#state.error === 'join-unconfirmed' && this.#unconfirmedJoin);
        const missing = target && !list.groups.some(group => group.groupId === target);
        if (missing) this.#set({ listFailed: false, rejoinId: undefined, rejoinAvailable: false, error: 'missing' });
        else this.#set({ listFailed: false, rejoinAvailable: !!id, error: this.#state.error === 'request' ? undefined : this.#state.error });
      }
      return list;
    } catch (reason) {
      if (this.#current(epoch) && revision === this.#directoryRevision) {
        const error = errorCode(reason);
        if (error === 'denied') await this.#reset(true, error).catch(() => {});
        else if (!this.#state.group) this.#set({ listFailed: true, rejoinAvailable: false });
      }
      throw reason;
    }
  }
  dismissLobbyError() {
    if (!this.#state.group && !this.#state.pending && this.#state.error) this.#set({ error: undefined });
  }
  create(name: string) {
    if (!name.trim() || name.trim().length > 200) return Promise.resolve();
    return this.#enter(undefined, name.trim());
  }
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
        this.#expect = { id, creating: !id };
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
        this.#ack = setTimeout(() => { void this.#reset(true, entryError('request', !id)).catch(() => {}); }, 10000);
      }
    } catch (reason) {
      if (this.#current(epoch)) {
        const error = errorCode(reason);
        // Join can be confirmed on the socket before its HTTP response is
        // lost. Creation still needs the ID assigned by the HTTP response.
        if (error === 'request' && id && this.snapshot().group?.groupId === id && !this.#expect) return;
        await this.#reset(this.#issued && error !== 'denied', entryError(error, !id)).catch(() => {});
      }
    }
  }

  #clearConfirmation() {
    clearTimeout(this.#confirmation?.timer);
    this.#confirmation = undefined;
    if (this.#state.awaiting) this.#set({ awaiting: undefined });
  }
  #track(action: SyncAction): Confirmation {
    this.#clearConfirmation();
    const before = this.#state;
    const receipt: Confirmation = { action, before, timer: setTimeout(() => {
      if (this.#confirmation?.action !== action) return;
      this.#clearConfirmation();
      this.#set({ error: 'request' });
    }, 10000) };
    this.#confirmation = receipt;
    this.#set({ awaiting: action.type, error: this.#state.error === 'request' ? undefined : this.#state.error });
    return receipt;
  }
  async refresh() {
    const group = this.#state.group;
    if (!group || !this.#state.connected || this.#state.pending) return;
    const epoch = this.#epoch;
    this.#set({ pending: true });
    try {
      const { groups } = await this.list();
      if (!this.#current(epoch)) return;
      if (!groups.some(item => item.groupId === group.groupId)) { await this.#reset(false, 'missing'); return; }
      // A room summary has no queue. Explicitly resubscribe to receive the authoritative queue and clock commands.
      await this.#enqueue(async () => {
        if (!this.#current(epoch)) return;
        this.#expect = { id: group.groupId };
        await this.#api.joinSyncGroup(this.slotId, group.groupId);
      });
      if (this.#current(epoch) && this.#expect) this.#ack = setTimeout(() => {
        this.#expect = undefined;
        this.#set({ error: 'request', pending: false });
      }, 10000);
    } catch (reason) {
      if (this.#current(epoch) && (this.#state.pending || errorCode(reason) === 'denied')) {
        this.#expect = undefined;
        if (errorCode(reason) === 'denied') await this.#reset(true, 'denied').catch(() => {});
        else this.#set({ error: 'request', pending: false });
      }
    }
  }

  #readGroup() {
    const group = this.#state.group;
    if (!group) return;
    const epoch = this.#epoch, revision = ++this.#groupRevision;
    void this.#api.getSyncGroup(this.slotId, group.groupId).then(updated => {
      const current = this.#state.group;
      if (!this.#current(epoch) || revision !== this.#groupRevision || !current || updated.groupId !== current.groupId) return;
      // Joining a paused room briefly sets the server to waiting without a matching resume event.
      // A roster read must not undo an explicit pause or a newer socket update.
      const keep = current !== group || current.state === 'paused' && updated.state === 'waiting';
      this.#set({ group: { ...current, participants: updated.participants, state: keep ? current.state : updated.state } });
    }).catch(() => {});
  }

  request(action: SyncAction, playback?: GroupPlayback) {
    const epoch = this.#epoch;
    return this.#enqueue(async () => {
      if (!this.#current(epoch) || !this.#state.group || this.#state.pending || !this.#state.connected ||
        playback && this.#state.playback !== playback) return;
      if ('queueId' in action && !this.#state.entries.some(row => row.queueId === action.queueId)) return;
      if ((action.type === 'next' || action.type === 'previous') && action.queueId !== this.#state.currentId) return;
      if (action.type === 'move' && (!Number.isSafeInteger(action.index) || action.index < 0 || action.index >= this.#state.entries.length)) return;
      let receipt: Confirmation | undefined;
      if (!['ping', 'buffering', 'ready'].includes(action.type)) {
        if (this.#confirmation && !playback && action.type !== 'stop') return;
        receipt = this.#track(action);
      }
      try {
        await this.#api.sendSyncAction(this.slotId, action);
        if (action.type === 'ignoreWait' && this.#current(epoch) && this.#confirmation?.action === action) {
          this.#clearConfirmation();
          this.#set({ ignoreWait: action.enabled });
        }
        // A paused room can finish waiting without broadcasting another state update.
        if (this.#current(epoch) && this.#state.group?.state === 'waiting' && this.#state.ignoreWait &&
          (action.type === 'ignoreWait' || action.type === 'ready')) this.#readGroup();
      }
      catch (reason) {
        if (this.#current(epoch)) {
          if (this.#confirmation?.action === action) this.#clearConfirmation();
          const error = errorCode(reason);
          if (error === 'request' && receipt?.observed) return;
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
      this.#clearConfirmation();
      clearInterval(this.#clockTimer);
      this.#set({ pending: false, group: event.group, rejoinId: undefined, rejoinAvailable: false, error: undefined });
      const epoch = this.#epoch;
      // Rejoining to refresh the queue can put this session back in the server's wait set.
      if (this.#state.ignoreWait) void this.request({ type: 'ignoreWait', enabled: true }).catch(() => {
        if (this.#current(epoch)) this.#set({ ignoreWait: false });
      });
      void this.request({ type: 'ping', milliseconds: this.#ping }).catch(() => {});
      this.#clockTimer = setInterval(() => { void this.#calibrate(epoch).catch(() => {}); }, 60000);
      return;
    }
    if (event.type === 'error') {
      if (event.groupId && event.groupId !== (group?.groupId ?? this.#expect?.id)) return;
      if (group || this.#expect) void this.#reset(false, group ? event.reason : entryError(event.reason, !!this.#expect?.creating),
        event.reason === 'not-member' ? group?.groupId ?? this.#expect?.id : undefined);
      return;
    }
    if (!group || event.groupId !== group.groupId) return;
    const confirm = () => {
      const pending = this.#confirmation;
      if (pending && confirms(pending.action, pending.before, event)) {
        // A server-selected seek or a concurrent navigation supersedes the
        // pending UI operation, but cannot prove a particular write arrived.
        const action = pending.action;
        pending.observed = action.type !== 'next' && action.type !== 'previous' &&
          (action.type !== 'seek' || event.type === 'command' && Math.abs(event.position - action.position) < 0.001);
        this.#clearConfirmation();
      }
    };
    switch (event.type) {
      case 'left': void this.#reset(false); break;
      case 'participants': this.#readGroup(); break;
      case 'state': confirm(); this.#set({ group: { ...group, state: event.state } }); break;
      case 'queue': {
        confirm();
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
            action => this.request(action, playback), () => this.#ended(entry), problem => {
              if (playback && this.#state.playback === playback) {
                playback.close();
                if (this.#state.awaiting !== 'ignoreWait') this.#clearConfirmation();
                this.#set({ playback: undefined, error: 'playback',
                  playbackProblem: typeof problem === 'string' && problem !== 'library:playError' ? problem : undefined });
              }
            });
        }
        this.#set({ ...queue, playback, error: this.#state.error === 'playback' ? undefined : this.#state.error, group: event.prepare && entry ? { ...group, state: 'waiting' } : group });
        break;
      }
      case 'command': {
        if (event.emittedAtMs < this.#lastCommand || event.queueId && event.queueId !== this.#state.currentId) return;
        confirm();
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
    this.#clearConfirmation();
    clearTimeout(this.#ack);
    clearTimeout(this.#stopTimer);
    clearInterval(this.#clockTimer);
    this.#state.playback?.close();
    this.#unconfirmedJoin = error === 'join-unconfirmed' ? this.#expect?.id : undefined;
    this.#expect = undefined;
    this.#release = undefined;
    this.#issued = false;
    this.#leaving = false;
    this.#lastCommand = -Infinity;
    this.#set({ ...empty, connected, rejoinId, rejoinAvailable: false, error, listFailed: false,
      group: undefined, playback: undefined, currentId: undefined, pending: shouldLeave });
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
    const id = this.#leaving ? undefined : this.#state.group?.groupId ?? this.#expect?.id ?? this.#state.rejoinId;
    return this.#reset(detaching || !!this.#expect, undefined, id, false).catch(() => {});
  }
  close() {
    this.#closed = true;
    this.#listeners.clear();
    return this.#reset(true).catch(() => {});
  }
}
