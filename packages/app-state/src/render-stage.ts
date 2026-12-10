export type HostRenderStage = 'idle' | 'web-media' | 'native-mpv' | 'web-engine' | 'openxr';

export interface StageTransitionHooks {
  onLeaveStage?(previous: HostRenderStage, next: HostRenderStage): Promise<void> | void;
  onEnterStage?(next: HostRenderStage, previous: HostRenderStage): Promise<void> | void;
}

/** Each playback session owns a separate backend handle, even when both use libmpv. */
export interface StageBackend {
  readonly kind: Exclude<HostRenderStage, 'idle'>;
  enter?(previous: HostRenderStage): Promise<void> | void;
  leave?(next: HostRenderStage): Promise<void> | void;
}

export class StageCoordinator {
  #active?: StageBackend;
  #pending: Promise<unknown> = Promise.resolve();
  readonly #defaults = new Map<HostRenderStage, StageBackend>();
  readonly #listeners = new Set<(stage: HostRenderStage, previous: HostRenderStage) => void>();

  constructor(hooks: StageTransitionHooks = {}) {
    for (const kind of ['web-media', 'native-mpv', 'web-engine', 'openxr'] as const) {
      this.#defaults.set(kind, {
        kind, enter: previous => hooks.onEnterStage?.(kind, previous), leave: next => hooks.onLeaveStage?.(kind, next),
      });
    }
  }

  get current(): HostRenderStage { return this.#active?.kind ?? 'idle'; }
  get active(): StageBackend | undefined { return this.#active; }

  subscribe(listener: (stage: HostRenderStage, previous: HostRenderStage) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.#pending.then(operation, operation);
    this.#pending = next;
    return next;
  }

  #publish(previous: HostRenderStage) {
    if (previous !== this.current) for (const listener of this.#listeners) listener(this.current, previous);
    return this.current;
  }

  async #change(target?: StageBackend) {
    const previous = this.current;
    if (this.#active === target) return previous;
    await this.#active?.leave?.(target?.kind ?? 'idle');
    this.#active = undefined;
    try { await target?.enter?.(previous); }
    catch (error) { this.#publish(previous); throw error; }
    this.#active = target;
    return this.#publish(previous);
  }

  switchTo(target: HostRenderStage | StageBackend): Promise<HostRenderStage> {
    return this.#enqueue(() => this.#change(typeof target === 'string' ? this.#defaults.get(target) : target));
  }

  release(owner: StageBackend): Promise<HostRenderStage> {
    return this.#enqueue(() => this.#active === owner ? this.#change() : this.current);
  }

  /** The platform has already completed a transition, e.g. Android restored the flat player on Activity return. */
  synchronize(target?: StageBackend): Promise<HostRenderStage> {
    return this.#enqueue(() => {
      const previous = this.current;
      this.#active = target;
      return this.#publish(previous);
    });
  }
}
