import type { ScopedStorage, SourceBookManifest, SourceBookProgressInput } from '@mediamanager/plugin-sdk';
import { colors, type ThemePolarity } from '@mediamanager/design-tokens';

export const readingThemes = ['light', 'sepia', 'dark'] as const;
export type ReadingTheme = ThemePolarity;

/** Ignore malformed publication metadata without replacing a valid enclosing language. */
export function readingLanguage(value?: string | null): string | undefined {
  const tag = value?.trim();
  if (!tag || tag.length > 64) return;
  try { return Intl.getCanonicalLocales(tag)[0]; } catch { return; }
}

export function readingColors(theme: ReadingTheme) {
  return { paper: theme === 'dark' ? colors.dark.canvas : colors[theme].surface1, ink: colors[theme].ink };
}

/** Page numbers start at one. Reflowable books use a percentage instead. */
export function readingTarget(input: string, count?: number) {
  const text = input.trim().replace(/[０-９٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15));
  if (count !== undefined) {
    const page = Number(text);
    if (/^\d+$/.test(text) && Number.isSafeInteger(page) && page >= 1 && page <= count) {
      return { kind: 'page', value: page - 1 } as const;
    }
    return;
  }
  const decimal = text.replace(/[,٫]/, '.');
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(decimal)) return;
  const percent = Number(decimal);
  if (percent <= 100) return { kind: 'fraction', value: percent / 100 } as const;
}

export function pageSpread(page: number, count: number, paired: boolean) {
  const size = paired ? 2 : 1;
  const first = page - page % size;
  return {
    pages: paired && first + 1 < count ? [first, first + 1] : [first],
    previous: first === 0 ? undefined : first - size,
    next: first + size >= count ? undefined : first + size,
  };
}

export function epubPagePosition(start: number, end: number, page: number, count: number) {
  // Core Text restores floor(anchor * count), Foliate round(anchor * (count - 1)).
  // Stay inside both intervals, including after the server rounds to ticks.
  const middle = (page + 0.5) / count;
  const anchor = count === 1 ? 0.01 : (middle + page / (count - 1)) / 2;
  return Math.min(1, start + (end - start) * anchor);
}

export type ReadingDirection = 'ltr' | 'rtl';
export type ReadingLayout = 'auto' | 'single' | 'paired';
export interface BookState {
  directionOverride?: ReadingDirection;
  pendingSync?: boolean;
  position?: number;
  finished?: boolean;
}
export function readDirection(value: unknown): ReadingDirection | undefined {
  return value === 'ltr' || value === 'rtl' ? value : undefined;
}

export function spreadsEnabled(layout: ReadingLayout, width: number, height: number, available: number) {
  return layout !== 'single' && width >= 640 && width > height && available >= 480;
}

export function pageTurn(direction: ReadingDirection, action: 'ArrowLeft' | 'ArrowRight' | 'PageDown' | 'PageUp') {
  return action === 'PageDown' || action === (direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
}

export function pageTap(physicalFraction: number, direction: ReadingDirection) {
  if (physicalFraction < 0 || physicalFraction > 1 || !Number.isFinite(physicalFraction)) return;
  if (physicalFraction < .3) return pageTurn(direction, 'ArrowLeft');
  if (physicalFraction > .7) return pageTurn(direction, 'ArrowRight');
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
    remember(location: SourceBookProgressInput & { count?: number; previous?: boolean; next?: boolean }, finished: boolean) {
      pending = 'fraction' in location ? { fraction: location.fraction, finished } : { page: location.page, finished };
    },
    discard() { pending = undefined; },
    flush,
  };
}

export type ReadingPhase = { stage: 'loading' | 'unpacking' | 'rendering'; done?: number; total?: number };
export type Chapter = { label: string; depth?: number; target: string | number };
export const bookFormats = ['epub', 'pdf', 'cbz', 'cbr', 'cb7', 'cbt'] as const;

export function bookFormat(name: string) {
  const match = /\.([a-z0-9]+)$/i.exec(name);
  return match && bookFormats.find(format => format === match[1]!.toLowerCase()) || undefined;
}

export function comicChapters(names: readonly string[]): Chapter[] {
  return names.map((name, target) => ({ label: name.replaceAll('\\', '/'), target }));
}

export function checkBookProgress(progress: SourceBookProgressInput, format?: SourceBookManifest['format']) {
  const { page, fraction, finished } = progress;
  if (format && (format === 'epub') !== (fraction !== undefined)) throw Error('Invalid reading format');
  if (finished !== undefined && typeof finished !== 'boolean') throw Error('Invalid reading status');
  if (fraction !== undefined ? (page !== undefined || !Number.isFinite(fraction) || fraction < 0 || fraction > 1)
    : !Number.isSafeInteger(page) || page! < 0) throw Error('Invalid reading position');
}

export function bookPreferences(store: Pick<ScopedStorage, 'get' | 'set' | 'delete'>, key: string, remote = false) {
  const direction = key + ':direction';
  return {
    async read(format: SourceBookManifest['format']): Promise<BookState> {
      const [position, override] = await Promise.all([store.get(key), store.get(direction)]);
      const state: BookState = { directionOverride: readDirection(override) };
      if (position) {
        const value = JSON.parse(position) as SourceBookProgressInput & { format?: string };
        if (remote && value?.format !== format) return state;
        const saved = format === 'epub' ? value?.fraction : value?.page;
        if (typeof saved === 'number' && saved >= 0 && (format === 'epub' ? saved <= 1 : Number.isSafeInteger(saved))) {
          state.position = saved;
          state.pendingSync = remote;
          if (value.finished === true) state.finished = true;
        }
      }
      return state;
    },
    direction(value: ReadingDirection | undefined) {
      if (value === undefined) return store.delete(direction);
      if (!readDirection(value)) throw Error('Invalid reading direction');
      return store.set(direction, value);
    },
    write(progress: SourceBookProgressInput, format?: SourceBookManifest['format']) {
      if (remote && !format) throw Error('Invalid reading format');
      checkBookProgress(progress, format);
      return store.set(key, JSON.stringify({ format, page: progress.page, fraction: progress.fraction,
        finished: !remote && progress.finished === true }));
    },
    clear: () => store.delete(key),
  };
}
