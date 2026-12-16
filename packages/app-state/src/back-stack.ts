import { createContext, createElement, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';

const levels = {
  library: 0, page: 1, files: 2,
  detail: 10, administration: 11,
  workspace: 20,
  stage: 30, immersive: 31, drawer: 32, modal: 33, confirmation: 34, selection: 35,
} as const;

export type BackLayer = keyof typeof levels;
export type BackInput = 'keyboard' | 'pointer' | 'history' | 'system' | 'remote';
export const navigationLabels = { back: 'library:musicBack', close: 'common:close', down: 'library:minimizePlayer' } as const;
type Handler = (input: BackInput) => void | Promise<unknown>;
interface Entry { layer: BackLayer; run: Handler; depth: number }

/** Registrations represent live screens. No URLs, credentials or user data belong in the host history. */
export class BackStack {
  readonly #entries = new Set<Entry>();
  readonly #listeners = new Set<() => void>();
  #consuming = false;
  get depth() {
    let count = 0;
    for (const entry of this.#entries) count += entry.depth;
    return count;
  }
  get top() {
    let top: Entry | undefined;
    for (const item of this.#entries) if (!top || levels[item.layer] >= levels[top.layer]) top = item;
    return top;
  }
  register(layer: BackLayer, run: Handler, depth = 1) {
    if (!Number.isSafeInteger(depth) || depth < 1) throw new RangeError('Invalid navigation depth');
    const entry = { layer, run, depth };
    this.#entries.add(entry);
    this.#notify();
    return () => { if (this.#entries.delete(entry)) this.#notify(); };
  }
  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #notify() { for (const listener of this.#listeners) listener(); }
  consume(input: BackInput) {
    const entry = this.top;
    if (!entry) return false;
    if (this.#consuming) return true;
    this.#consuming = true;
    let pending: ReturnType<Handler>;
    try {
      pending = entry.run(input);
    } catch (reason) {
      this.#consuming = false;
      throw reason;
    }
    const finish = () => { this.#consuming = false; this.#notify(); };
    if (pending) void pending.then(finish, finish);
    else this.#consuming = false;
    return true;
  }
}

export const backStack = new BackStack();
const Active = createContext(true);

export function BackScope({ active, children }: { active: boolean; children: ReactNode }) {
  return createElement(Active.Provider, { value: useContext(Active) && active }, children);
}

export function useForeground() { return useContext(Active); }

export function useBackAction(layer: BackLayer, handle?: Handler, depth = 1) {
  const active = useContext(Active) && !!handle && depth > 0;
  const current = useRef(handle);
  useLayoutEffect(() => { current.current = handle; });
  useLayoutEffect(() => {
    if (active) return backStack.register(layer, input => current.current?.(input), depth);
  }, [layer, depth, active]);
}
