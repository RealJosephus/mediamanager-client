import { useLayoutEffect, useSyncExternalStore } from 'react';
import type { SourcePreparedStream } from '@mediamanager/plugin-sdk';

export interface CaptionSelection {
  /** The source index, -1 when off, or undefined if the mapping is ambiguous. */
  selected?: number;
  selectable(index: number): boolean;
  select(index: number): Promise<void>;
}
type Policy = NonNullable<SourcePreparedStream['rewindSubtitles']>;
type Schedule = (work: () => void, ms: number) => () => void;

function later(work: () => void, ms: number) {
  const timer = setTimeout(work, ms);
  return () => clearTimeout(timer);
}

/** Scope the override to one decoder revision. A manual selection always supersedes the timer. */
export function rewindSubtitles(policy: Policy, inspect: () => Promise<CaptionSelection | undefined>,
  failed: () => void, schedule: Schedule = later) {
  const { fullIndex, forcedIndices } = policy;
  let generation = 0, timeoutMs = 0;
  let cancelTimer: (() => void) | undefined;
  let original: number | undefined;
  let showing = false;
  const listeners = new Set<() => void>();
  let queue = Promise.resolve();
  function publish() {
    for (const listener of listeners) listener();
  }
  function cancel() {
    generation++;
    cancelTimer?.();
    cancelTimer = undefined;
    timeoutMs = 0;
    original = undefined;
    if (showing) { showing = false; publish(); }
  }
  function enqueue(work: (version: number) => Promise<void>) {
    const version = generation;
    queue = queue.then(() => {
      if (version === generation) return work(version);
    }).catch(() => {
      if (version === generation) { cancel(); failed(); }
    });
    return queue;
  }
  function restore() {
    return enqueue(async version => {
      const current = await inspect();
      if (generation !== version) return;
      if (original !== undefined && current?.selected === fullIndex && current.selectable(original)) {
        await current.select(original);
      }
      if (generation === version) cancel();
    });
  }
  function skip(seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return Promise.resolve();
    cancelTimer?.();
    return enqueue(async version => {
      const current = await inspect();
      if (generation !== version) return;
      if (!current || current.selected === undefined || !current.selectable(fullIndex) ||
          (original !== undefined ? current.selected !== fullIndex :
            current.selected !== -1 && !forcedIndices.includes(current.selected))) return cancel();
      if (original === undefined) {
        if (current.selected === fullIndex || !current.selectable(current.selected)) return;
        original = current.selected;
        await current.select(fullIndex);
        if (generation !== version) return;
        showing = true;
        publish();
      }
      cancelTimer?.();
      timeoutMs = Math.min(30000, timeoutMs + Math.max(seconds * 1000, 10000) + 2000);
      cancelTimer = schedule(() => { if (generation === version) void restore(); }, timeoutMs);
    });
  }
  return {
    skip, cancel,
    /** Reopening at a different quality must not turn a timed override into a permanent choice. */
    persistent(selected?: number) { return original !== undefined && selected === fullIndex ? original : selected; },
    current: () => showing ? fullIndex : undefined,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export type RewindSubtitles = ReturnType<typeof rewindSubtitles>;
const none = () => undefined;
const noop = () => none;
export function useRewindTrack(control?: RewindSubtitles) {
  useLayoutEffect(() => () => control?.cancel(), [control]);
  return useSyncExternalStore(control?.subscribe ?? noop, control?.current ?? none);
}
