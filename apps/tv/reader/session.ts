import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';

export type Location = { page: number; count: number } | { fraction: number; previous: boolean; next: boolean };
export type ReaderEvent = { kind: 'page'; location: Location; excerpt?: string } | { kind: 'password'; wrong: boolean } | { kind: 'error' };

export function epubPagePosition(start: number, end: number, page: number, count: number) {
  // Core Text restores floor(anchor * count), Foliate round(anchor * (count - 1)).
  // Stay inside both intervals, including after the server rounds to ticks.
  const middle = (page + 0.5) / count;
  const anchor = count === 1 ? 0.01 : (middle + page / (count - 1)) / 2;
  return Math.min(1, start + (end - start) * anchor);
}

// Keep at most one write in flight, including while Back is draining it. A failed
// write remains retryable unless the reader has already reached a newer position.
export function bookProgress(save: (position: SourceBookProgressInput) => Promise<void>) {
  let pending: SourceBookProgressInput | undefined;
  let writing: Promise<void> | undefined;
  async function drain() {
    while (pending) {
      const position = pending;
      pending = undefined;
      try { await save(position); }
      catch (error) { pending ??= position; throw error; }
    }
  }
  function flush() {
    if (!writing && pending) writing = drain().finally(() => { writing = undefined; });
    return writing ?? Promise.resolve();
  }
  return {
    remember(location: Location, finished: boolean) {
      pending = 'fraction' in location ? { fraction: location.fraction, finished } : { page: location.page, finished };
    },
    flush,
  };
}
