// Keep the extracted originals of the visible spread and at most one neighbor.
// Repaint from the original when alignment changes, never from a resized PNG.
export function comicFiles<T>(extract: (page: number) => Promise<T>, discard: (file: T) => void) {
  const pages = new Map<number, Promise<T>>();
  const retiring = new Set<Promise<void>>();
  function read(index: number) {
    const current = pages.get(index);
    if (current) return current;
    const pending = extract(index);
    pages.set(index, pending);
    void pending.catch(() => { if (pages.get(index) === pending) pages.delete(index); });
    return pending;
  }
  function retain(visible: readonly number[], neighbor?: number) {
    for (const [index, pending] of pages) {
      if (visible.includes(index) || index === neighbor) continue;
      pages.delete(index);
      // A stale prefetch must not hold up the newly visible spread.
      const retired = pending.then(discard).catch(() => undefined);
      retiring.add(retired);
      void retired.then(() => retiring.delete(retired));
    }
  }
  return {
    read, retain,
    async close() {
      retain([]);
      await Promise.all(retiring);
    },
  };
}
