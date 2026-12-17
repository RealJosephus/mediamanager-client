// A layout change reuses the original comic images or chapter text. Keep the
// visible sources and at most one neighbor, including any in-flight read.
export function readerSources<T>(extract: (index: number) => Promise<T>, discard?: (source: T) => void) {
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
      const retired = pending.then(source => discard?.(source)).catch(() => undefined);
      retiring.add(retired);
      void retired.then(() => retiring.delete(retired));
    }
  }
  return {
    read, retain,
    async prefetch(index: number) {
      // Failed speculative reads are evicted so an explicit turn can retry.
      try { await read(index); } catch { /* The visible page is unaffected. */ }
    },
    async close() {
      retain([]);
      await Promise.all(retiring);
    },
  };
}
