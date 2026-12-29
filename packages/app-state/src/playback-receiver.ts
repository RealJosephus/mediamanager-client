import type { SourceDeviceCommand, SourcePlaybackOutput, SourcePlaybackQueue, SourceQueueEditCommand, SourceReceiverCommand, SourceReceiverControls, SourceReceiverMessage } from '@mediamanager/plugin-sdk';
import type { createLibraryHub, LibraryReceiverMedia } from './library.ts';
import { newLibraryId } from './library-id.ts';
import type { QueuedTrack } from './music-queue.ts';
import { openSharedSockets, type LibraryRealtimeNotice } from './realtime-sockets.ts';

type ReceiverHub = ReturnType<typeof createLibraryHub>;
type ReceiverSource = Pick<ReceiverHub, 'realtimeSlots' | 'setPlaybackReceiver' | 'decodeDeviceCommand'>
  & Partial<Pick<ReceiverHub, 'receiverPreview'>>;
export type ReceiverState = 'connecting' | 'listening' | 'disconnected' | 'registration-failed' | 'command-failed';
/** One immutable set per attached decoder. Only source indices can cross the socket. */
export interface ReceiverTracks {
  audio: readonly number[];
  subtitle: readonly number[];
  toggleStatistics?(): void;
  toggleControls?(): void;
  toggleFullscreen?(): void;
}
export interface ReceiverMessage {
  readonly title?: string;
  readonly text: string;
  readonly timed: boolean;
  dismiss(): void;
}
export type DisplayReceiverMessage = (message?: ReceiverMessage) => void;

export type ReceiverPreview = { dismiss(): void } & (
  | { state: 'loading' }
  | { state: 'failed'; retry(): void }
  | { state: 'ready'; card: Awaited<ReturnType<ReceiverHub['receiverPreview']>> });
interface PreviewSurface {
  idle(): boolean;
  show(preview?: ReceiverPreview): void;
}

// Keep catalog reads off the transport lane. A slow lookup must never delay
// Play or Stop, and only the latest idle selection can reach the screen.
function receiverPreviews(read: NonNullable<ReceiverSource['receiverPreview']>, slot: string, surface: PreviewSurface) {
  let current: AbortController | undefined;
  function clear() {
    if (!current) return;
    current.abort();
    current = undefined;
    surface.show();
  }
  function request(id: string) {
    if (!surface.idle() || typeof id !== 'string' || !id.trim()) return;
    current?.abort();
    const controller = current = new AbortController();
    const valid = () => controller === current && surface.idle();
    const dismiss = () => { if (controller === current) clear(); };
    surface.show({ state: 'loading', dismiss });
    void read(slot, id, controller.signal).then(card => {
      if (valid()) surface.show({ state: 'ready', card, dismiss });
    }, () => {
      if (valid()) surface.show({ state: 'failed', dismiss, retry() { if (valid()) request(id); } });
    });
  }
  return { request, clear };
}

// Messages never block decoder commands. Expire timed notices even while
// queued, and discard everything on disconnect, account change or suspension.
function receiverMessages(display: DisplayReceiverMessage) {
  type Entry = ReceiverMessage & { expires?: ReturnType<typeof setTimeout> };
  const entries: Entry[] = [];
  function remove(entry: Entry) {
    const index = entries.indexOf(entry);
    if (index < 0) return;
    clearTimeout(entry.expires);
    entries.splice(index, 1);
    if (index === 0) display(entries[0]);
  }
  return {
    push({ title, text, timeoutMs }: SourceReceiverMessage) {
      if (entries.length >= 8 || typeof text !== 'string' || !text.trim() || text.length > 4096 ||
          title !== undefined && (typeof title !== 'string' || title.length > 256) ||
          timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) return;
      const message: Entry = { title, text, timed: timeoutMs !== undefined, dismiss: () => remove(message) };
      if (timeoutMs !== undefined) message.expires = setTimeout(message.dismiss, timeoutMs);
      entries.push(message);
      if (entries.length === 1) display(message);
    },
    clear() {
      if (!entries.length) return;
      for (const entry of entries) clearTimeout(entry.expires);
      entries.length = 0;
      display();
    },
  };
}
/** A platform that already owns the slot's socket must route commands from
 * that connection. Revocation retires the device until the user retries. */
export type ReceiverTransport = (notify: (notice: LibraryRealtimeNotice) => void,
  receive: (slotId: string, message: unknown) => void, revoked: () => void) => {
    replace(slots: ReturnType<ReceiverSource['realtimeSlots']>): void;
    close(): Promise<unknown>;
  };

type QueueCommand = Extract<SourceDeviceCommand, { type: 'play' | 'enqueue' | 'next' | 'previous' | 'repeat' | 'shuffle' }>;
export function isReceiverQueueCommand(command: SourceReceiverCommand): command is QueueCommand | SourceQueueEditCommand {
  return ['play', 'enqueue', 'next', 'previous', 'repeat', 'shuffle', 'select-entry', 'move-entry', 'remove-entries'].includes(command.type);
}
interface ReceiverEntry {
  readonly itemId: string;
  readonly queueId: string;
  readonly versionId?: string;
  readonly audio?: number;
  readonly subtitle?: number;
}
export interface ReceiverQueue extends SourcePlaybackQueue {
  readonly entries: readonly ReceiverEntry[];
  /** Private restoration order. Never pass edition or track choices to the controller. */
  readonly original?: readonly ReceiverEntry[];
}

export type ReceiverControl = Exclude<SourceDeviceCommand, QueueCommand | { type: 'stop' }>;
interface ClipTransport {
  apply(command: ReceiverControl): Promise<void> | void;
  report?(): void;
}
type ReceiverEndpoint = Pick<ReturnType<typeof openPlaybackReceiver>, 'output' | 'advance' | 'savedSound'>;

/** Transport calls belong to one queue occurrence. Reopening its decoder
 * retires old controls, while commands received during startup remain ordered. */
export abstract class ReceiverClip {
  private control?: ClipTransport;
  private commands: { command: ReceiverControl; valid(): boolean }[] = [];
  private running = Promise.resolve();
  private closing?: Promise<void>;
  protected retired = false;
  queue: ReceiverQueue;
  readonly receiver: ReceiverEndpoint;
  private failed: () => void;
  constructor(queue: ReceiverQueue, receiver: ReceiverEndpoint, failed: () => void) {
    this.queue = queue;
    this.receiver = receiver;
    this.failed = failed;
  }
  attach(control: ClipTransport) {
    if (this.retired) return () => {};
    this.control = control;
    for (const { command, valid } of this.commands.splice(0)) {
      void this.send(command, valid).catch(() => { if (!this.retired && valid()) this.failed(); });
    }
    return () => {
      if (this.control !== control) return;
      this.control = undefined;
      this.receiver.output();
    };
  }
  async send(command: ReceiverControl, valid: () => boolean) {
    if (!valid() || this.retired) return;
    const transport = this.control;
    if (!transport) {
      if (this.commands.length >= 16) throw Error('unavailable');
      this.commands.push({ command, valid });
      return;
    }
    const run = this.running.then(async () => {
      if (valid() && !this.retired && this.control === transport) await transport.apply(command);
    });
    this.running = run.catch(() => {});
    await run;
  }
  protected report() { this.control?.report?.(); }
  protected abstract finish(): Promise<void>;
  change(queue: ReceiverQueue) {
    if (this.retired) return;
    this.queue = queue;
    this.report();
  }
  stop() {
    if (this.closing) return this.closing;
    this.retired = true;
    this.control = undefined;
    this.commands.length = 0;
    this.receiver.output();
    this.closing = this.finish();
    return this.closing;
  }
}

let audioKey = 0;
/** A remote listening session never mutates the viewer's saved local queue. */
export class ReceivedAudio extends ReceiverClip {
  readonly kind = 'audio';
  readonly entry: QueuedTrack;
  readonly position: number;
  private output?: SourcePlaybackOutput;
  private session?: { stop(): Promise<void>; progress(): void };
  constructor(media: Extract<LibraryReceiverMedia, { kind: 'audio' }>, position: number, queue: ReceiverQueue,
    receiver: ReceiverEndpoint, failed: () => void) {
    super(queue, receiver, failed);
    this.position = position;
    this.entry = { key: ++audioKey, slotId: media.slotId, track: media.track, mediaSourceId: media.versionId };
  }
  bindSession(session: { stop(): Promise<void>; progress(): void }) {
    if (this.retired) void session.stop().catch(() => {});
    else this.session = session;
    return () => { if (session === this.session) this.session = undefined; };
  }
  protected override report() { this.session?.progress(); }
  protected async finish() { await this.session?.stop(); }
  updateLevels(output?: SourcePlaybackOutput) {
    if (this.retired) return;
    const changed = this.output?.volume !== output?.volume || this.output?.muted !== output?.muted;
    this.output = output;
    this.receiver.output(output);
    if (changed) this.report();
  }
  snapshot() {
    const { entries, index, repeat, shuffled } = this.queue;
    return { volume: this.output?.volume, muted: this.output?.muted, queue: {
      entries: entries.map(({ itemId, queueId }) => ({ itemId, queueId })), index, repeat, shuffled,
    } };
  }
}

export function receiverHasNext(queue?: ReceiverQueue) {
  return !!queue && (queue.index + 1 < queue.entries.length || queue.repeat === 'one' || queue.repeat === 'all');
}

/** A continuation plays inside the same occurrence. Report its own item ID
 * while retaining the main item for replay, edits and repeat-one. */
export function receiverVideoQueue(queue: ReceiverQueue, playingId: string): SourcePlaybackQueue {
  const { index, repeat, shuffled } = queue;
  return { index, repeat, shuffled, entries: queue.entries.map(({ itemId, queueId }, i) =>
    ({ itemId: i === index ? playingId : itemId, queueId })) };
}

function shuffleQueue(current: ReceiverQueue, enabled: boolean): ReceiverQueue {
  if (typeof enabled !== 'boolean') throw Error('queue');
  if (enabled === !!current.shuffled) return current;
  const selected = current.entries[current.index]!;
  if (!enabled) {
    const { original, ...rest } = current;
    const index = original?.indexOf(selected) ?? -1;
    if (!original || index < 0) throw Error('queue');
    return { ...rest, entries: original, index, shuffled: false };
  }
  const entries = current.entries.slice();
  entries.splice(current.index, 1);
  for (let i = entries.length - 1; i > 0; i--) {
    const other = Math.floor(Math.random() * (i + 1));
    [entries[i], entries[other]] = [entries[other]!, entries[i]!];
  }
  entries.unshift(selected);
  return { ...current, entries, index: 0, shuffled: true, original: current.entries };
}

// Keep source identities until their turn to play. Each insertion receives
// a distinct ID, even when the same item occurs several times in one frame.
export function updateReceiverQueue(command: QueueCommand, current?: ReceiverQueue,
  createId: () => string = newLibraryId): ReceiverQueue | undefined {
  if (command.type === 'repeat') {
    if (!['none', 'one', 'all'].includes(command.mode)) throw Error('queue');
    return current && { ...current, repeat: command.mode };
  }
  if (command.type === 'shuffle') return current && shuffleQueue(current, command.enabled);
  if (command.type === 'next' || command.type === 'previous') {
    if (!current) return;
    const index = command.type === 'previous' ? current.index - 1 : current.repeat === 'one' ? current.index
      : current.repeat === 'all' ? (current.index + 1) % current.entries.length : current.index + 1;
    if (current.entries[index]) return { ...current, index };
    return;
  }
  const ids = command.type === 'play' ? command.queue?.itemIds ?? [command.itemId] : command.itemIds;
  const index = command.type === 'play' ? command.queue?.index ?? 0 : 0;
  if (!Array.isArray(ids) || !ids.length || !Number.isSafeInteger(index) || !ids[index] ||
      command.type === 'enqueue' && !['next', 'last'].includes(command.placement) ||
      ids.some(id => typeof id !== 'string' || !id.trim()) ||
      command.type === 'play' && ids[index] !== command.itemId) throw Error('queue');
  const entries = ids.map((itemId, offset) => ({
    itemId, queueId: createId(),
    ...command.type === 'play' && offset === index && { versionId: command.versionId, audio: command.audio, subtitle: command.subtitle },
  }));
  if (command.type === 'play' || !current) return { index, entries, repeat: 'none', shuffled: false };
  const selected = current.entries[current.index]!;
  function insert(order: readonly ReceiverEntry[]) {
    const at = command.type === 'enqueue' && command.placement === 'next' ? order.indexOf(selected) + 1 : order.length;
    return [...order.slice(0, at), ...entries, ...order.slice(at)];
  }
  return { ...current, entries: insert(current.entries), original: current.original && insert(current.original) };
}

type QueueChange = { action: 'open' | 'update'; queue: ReceiverQueue } | { action: 'stop' };

// Reject a stale edit as a unit. The same source item can occur several
// times with different track selections and separate playback lifetimes.
export function changeReceiverQueue(command: QueueCommand | SourceQueueEditCommand, current?: ReceiverQueue,
  createId?: () => string): QueueChange | undefined {
  if (command.type === 'select-entry' || command.type === 'move-entry' || command.type === 'remove-entries') {
    if (!current) return;
    const playing = current.entries[current.index]!;
    if (command.type === 'remove-entries') {
      if (!Array.isArray(command.queueIds) || !command.queueIds.length) return;
      const removed = new Set(command.queueIds);
      if (removed.size !== command.queueIds.length) return;
      const keep = (entry: ReceiverEntry) => !removed.has(entry.queueId);
      const entries = current.entries.filter(keep);
      if (entries.length + removed.size !== current.entries.length) return;
      if (!entries.length) return { action: 'stop' };
      const index = entries.indexOf(playing);
      return { action: index < 0 ? 'open' : 'update',
        queue: { ...current, entries, index: Math.max(0, index), original: current.original?.filter(keep) } };
    }
    const index = current.entries.findIndex(entry => entry.queueId === command.queueId);
    if (index < 0) return;
    if (command.type === 'select-entry') return { action: 'open', queue: { ...current, index } };
    if (!Number.isSafeInteger(command.index) || command.index === index || !current.entries[command.index]) return;
    const entries = current.entries.slice();
    entries.splice(command.index, 0, entries.splice(index, 1)[0]!);
    // A move edits the visible order. Disabling shuffle restores the pre-shuffle order.
    return { action: 'update', queue: { ...current, entries, index: entries.indexOf(playing) } };
  }
  const queue = updateReceiverQueue(command, current, createId);
  if (!queue) return;
  const update = current && (command.type === 'enqueue' || command.type === 'repeat' || command.type === 'shuffle');
  return { action: update ? 'update' : 'open', queue };
}

const transitions = new WeakMap<ReceiverSource, Map<string, Promise<void>>>();

// Serialize capability announcements across reconnection, backgrounding and
// rapid dismissal/re-entry. A late unregister must not silence a new receiver.
function announce(source: ReceiverSource, slot: string, enabled: boolean, controls?: SourceReceiverControls) {
  let pending = transitions.get(source);
  if (!pending) transitions.set(source, pending = new Map());
  const request = (pending.get(slot) ?? Promise.resolve()).then(() => source.setPlaybackReceiver(slot, enabled, controls));
  const settled = request.catch(() => {});
  pending.set(slot, settled);
  void settled.then(() => { if (pending.get(slot) === settled) pending.delete(slot); });
  return request;
}

export function openPlaybackReceiver(source: ReceiverSource, slot: string, state: (value: ReceiverState) => void,
  deliver: (command: SourceReceiverCommand, active: () => boolean) => Promise<void>,
  connect: ReceiverTransport = (notify, receive) => openSharedSockets(source, notify, receive),
  display?: DisplayReceiverMessage, audioPlayback = false, surface?: PreviewSurface) {
  let active = false, closed = false, ready = false, announced = false;
  let generation = 0, publication = 0, queued = 0, playback = 0;
  const messages = display && receiverMessages(display);
  const previews = surface && source.receiverPreview && receiverPreviews(source.receiverPreview.bind(source), slot, surface);
  let opening: object | undefined;
  let controls: SourceReceiverControls = { volume: false, mute: false, queueModes: true, queueEdits: true,
    ...audioPlayback && { audioPlayback: true }, ...messages && { messages: true }, ...previews && { itemPreviews: true } };
  let tracks: ReceiverTracks | undefined;
  // Keep the receiver's sound through decoder changes, including a silent
  // video between songs. Track IDs and playback speed belong to one item.
  let sound: SourcePlaybackOutput | undefined;
  let decoding = Promise.resolve(), pending = Promise.resolve();
  let retire = Promise.resolve();
  function reset() {
    generation++;
    ready = false;
    messages?.clear();
    opening = undefined;
    previews?.clear();
    if (announced) retire = announce(source, slot, false).catch(() => {});
    announced = false;
  }
  function publish() {
    const session = generation, sequence = ++publication;
    announced = true;
    void announce(source, slot, true, controls).then(() => {
      if (generation !== session || publication !== sequence) return;
      ready = true;
      state('listening');
    }, () => {
      if (generation !== session || publication !== sequence) return;
      reset();
      state('registration-failed');
      sockets.replace([]);
    });
  }
  const sockets = connect(notice => {
    if (!active || notice.slotId !== slot || closed) return;
    if (notice.type === 'disconnected') {
      reset();
      state('disconnected');
    } else if (notice.type === 'connected') {
      generation++;
      publish();
    }
  }, (id, message) => {
    if (!ready || slot !== id || queued >= 32) return;
    const session = generation;
    const decoder = tracks;
    const connected = () => ready && session === generation && active && !closed;
    queued++;
    // Validate frames in wire order without waiting on a slow media open.
    // Only an authenticated replacement or stop may invalidate that open.
    const operation = {};
    const decoded = decoding.then(async () => {
      if (!connected()) return;
      const command = await source.decodeDeviceCommand(id, message);
      if (!command || !connected()) return;
      if (command.type === 'message') { messages?.push(command); return; }
      if (command.type === 'preview') {
        if (!opening) previews?.request(command.itemId);
        return;
      }
      if (command.type === 'play' || command.type === 'enqueue' || command.type === 'stop') {
        opening = operation;
        previews?.clear();
      }
      if (command.type === 'play' || command.type === 'stop') playback++;
      return { command, sequence: playback };
    });
    decoding = decoded.then(() => {}, () => {});
    pending = pending.then(async () => {
      const request = await decoded;
      if (!request || !connected()) return;
      const { command, sequence } = request;
      const current = () => connected() && (command.type === 'stop' || sequence === playback);
      if (!current()) return;
      try {
        // The socket may outlive many decoders. Do not defer overlay input
        // to the next item or let an old frame act after a track replacement.
        if (command.type === 'toggle-stats' || command.type === 'toggle-osd' || command.type === 'toggle-fullscreen') {
          if (decoder && decoder === tracks && !opening) {
            if (command.type === 'toggle-stats') decoder.toggleStatistics?.();
            else if (command.type === 'toggle-fullscreen') decoder.toggleFullscreen?.();
            else decoder.toggleControls?.();
          }
          return;
        }
        if (['volume', 'volume-up', 'volume-down'].includes(command.type) && !controls.volume) return;
        if (['mute', 'unmute', 'toggle-mute'].includes(command.type) && !controls.mute) return;
        if (command.type === 'audio-track' && (tracks !== decoder || !controls.audioTracks || !tracks?.audio.includes(command.index))) return;
        if (command.type === 'subtitle-track' && (tracks !== decoder || !controls.subtitleTracks
          || command.index !== -1 && !tracks?.subtitle.includes(command.index))) return;
        await deliver(command, current);
        if (current()) state('listening');
      } catch { if (current()) state('command-failed'); }
    }).catch(() => { if (connected()) state('command-failed'); }).finally(() => {
      if (opening === operation) opening = undefined;
      queued--;
    });
  }, () => {
    if (!active || closed) return;
    reset();
    state('registration-failed');
    sockets.replace([]);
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
  // EOF, continuation opens and local Next share the same ordered lane as
  // socket commands. An authenticated Stop or Play can invalidate a slow read.
  function transition(stillPlaying: () => boolean, open: (current: () => boolean) => Promise<void>) {
    const session = generation, sequence = playback;
    const current = () => ready && session === generation && sequence === playback && active && !closed;
    pending = pending.then(async () => {
      if (!current() || !stillPlaying()) return;
      try {
        await open(current);
        if (current()) state('listening');
      } catch { if (current()) state('command-failed'); }
    });
    return pending;
  }
  return {
    enable, transition,
    advance(stillPlaying: () => boolean, direction: 'next' | 'previous' = 'next') {
      return transition(stillPlaying, current => deliver({ type: direction }, current));
    },
    savedSound() { return sound && { ...sound }; },
    output(output?: SourcePlaybackOutput, available?: ReceiverTracks) {
      if (closed) return;
      const volume = typeof output?.volume === 'number' && Number.isFinite(output.volume) && output.volume >= 0 && output.volume <= 100;
      const mute = typeof output?.muted === 'boolean';
      if (volume || mute) sound = {
        volume: volume ? output!.volume : sound?.volume,
        muted: mute ? output!.muted : sound?.muted,
      };
      tracks = available;
      const audioTracks = (tracks?.audio.length ?? 0) > 1, subtitleTracks = !!tracks?.subtitle.length;
      const statistics = !!tracks?.toggleStatistics, onScreenDisplay = !!tracks?.toggleControls;
      const fullscreen = !!tracks?.toggleFullscreen;
      if (volume === controls.volume && mute === controls.mute &&
          fullscreen === !!controls.fullscreen &&
          statistics === !!controls.statistics && onScreenDisplay === !!controls.onScreenDisplay &&
          audioTracks === !!controls.audioTracks && subtitleTracks === !!controls.subtitleTracks) return;
      controls = { ...controls, volume, mute, audioTracks, subtitleTracks, statistics, onScreenDisplay, fullscreen };
      if (active && announced) publish();
    },
    async close() {
      closed = true;
      sound = undefined;
      reset();
      await Promise.all([sockets.close(), retire, pending]);
    },
  };
}
