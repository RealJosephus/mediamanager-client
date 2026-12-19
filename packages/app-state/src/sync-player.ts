import type { SyncAction, SyncCommand, SyncQueueEntry } from '@mediamanager/plugin-sdk';
import type { PlaybackFailure } from './video.ts';

type FailureHandler = (problem?: PlaybackFailure) => void;

export interface SyncPlayer {
  state(): { time: number; paused: boolean; ended: boolean; buffering?: boolean };
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number): Promise<void>;
}

/** A decoder binding is valid for one server-selected occurrence and preparation only. */
export class GroupPlayback {
  readonly entry: SyncQueueEntry;
  readonly position: number;
  readonly revision: number;
  readonly #serverNow: () => number;
  readonly #send: (action: SyncAction) => Promise<void>;
  readonly #onEnd: () => void;
  readonly #onFailure: FailureHandler;
  #player?: SyncPlayer;
  #command?: SyncCommand;
  #preparePosition: number;
  #timer?: ReturnType<typeof setTimeout>;
  #work = Promise.resolve();
  #generation = 0;
  #applying = false;
  #needsReady = true;
  #buffering = false;
  #driftingSince?: number;
  #ended = false;
  #closed = false;

  constructor(entry: SyncQueueEntry, position: number, revision: number, serverNow: () => number,
    send: (action: SyncAction) => Promise<void>, onEnd: () => void, onFailure: FailureHandler) {
    this.entry = entry;
    this.position = position;
    this.#preparePosition = position;
    this.revision = revision;
    this.#serverNow = serverNow;
    this.#send = send;
    this.#onEnd = onEnd;
    this.#onFailure = onFailure;
  }

  get active() { return !this.#closed; }
  request(action: SyncAction) { return this.active ? this.#send(action) : Promise.resolve(); }
  failed(problem?: PlaybackFailure) { if (this.active) this.#onFailure(problem); }

  reopening(position: number, playing: boolean) {
    this.#generation++;
    clearTimeout(this.#timer);
    this.#player = undefined;
    this.#preparePosition = position;
    this.#command = undefined;
    this.#needsReady = true;
    return this.request({ type: 'buffering', queueId: this.entry.queueId, position, playing, serverTimeMs: this.#serverNow() })
      .catch(reason => { this.failed(); throw reason; });
  }

  attach(player: SyncPlayer) {
    if (this.#closed) return () => {};
    this.#player = player;
    this.#needsReady = true;
    this.#buffering = false;
    this.#ended = false;
    this.#apply();
    return () => {
      if (this.#player !== player) return;
      this.#generation++;
      clearTimeout(this.#timer);
      this.#player = undefined;
      this.#applying = false;
    };
  }

  command(command: SyncCommand) {
    if (!this.active || command.queueId !== this.entry.queueId ||
      this.#command && command.emittedAtMs < this.#command.emittedAtMs) return;
    this.#command = command;
    this.#apply();
  }

  #apply() {
    const player = this.#player, command = this.#command;
    if (!player) return;
    const generation = ++this.#generation;
    this.#driftingSince = undefined;
    const valid = () => generation === this.#generation && this.#player === player && this.active;
    clearTimeout(this.#timer);
    this.#applying = true;
    const apply = () => {
      this.#work = this.#work.then(async () => {
        if (!valid()) return;
        const play = command?.operation === 'play';
        const target = command ? command.position + (play ? Math.max(0, this.#serverNow() - command.atMs) / 1000 : 0) : this.#preparePosition;
        if (!play && !player.state().paused) await player.pause();
        if (!valid()) return;
        if (Math.abs(player.state().time - target) > 0.18) await player.seek(target);
        if (!valid()) return;
        if (play && player.state().paused) await player.play();
        if (!valid()) return;
        if (command?.operation === 'seek') this.#needsReady = true;
        this.#applying = false;
        this.observe();
      }).catch(() => { if (valid()) this.failed(); });
    };
    const wait = command ? command.atMs - this.#serverNow() : 0;
    if (wait > 0) this.#timer = setTimeout(apply, wait);
    else apply();
  }

  /** Called after decoder open/seek and on real player state changes (including cache stalls). */
  observe() {
    const state = this.#player?.state();
    if (!this.active || !state || !Number.isFinite(state.time)) return;
    const buffering = Boolean(state.buffering);
    if (this.#applying && !(buffering && this.#command?.operation === 'play')) return;
    if (state.ended) {
      if (!this.#ended) { this.#ended = true; this.#onEnd(); }
      return;
    }
    this.#ended = false;
    const command = this.#command;
    const now = this.#serverNow();
    if (!buffering && !state.paused && command?.operation === 'play' && now >= command.atMs &&
      Math.abs(command.position + (now - command.atMs) / 1000 - state.time) > 0.75) {
      this.#driftingSince ??= now;
      if (now - this.#driftingSince >= 1000) { this.#apply(); return; }
    } else this.#driftingSince = undefined;
    if (buffering === this.#buffering && (buffering || !this.#needsReady)) return;
    this.#buffering = buffering;
    this.#needsReady = buffering;
    void this.request({ type: buffering ? 'buffering' : 'ready', queueId: this.entry.queueId,
      position: Math.max(0, state.time), playing: !state.paused, serverTimeMs: now }).catch(() => this.failed());
  }

  close() {
    this.#closed = true;
    this.#generation++;
    clearTimeout(this.#timer);
    const player = this.#player;
    this.#player = undefined;
    if (player) void player.pause().catch(() => {});
  }
}
