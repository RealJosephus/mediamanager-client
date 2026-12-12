import { colors, type ThemePolarity } from '@mediamanager/design-tokens';

export const readingThemes = ['light', 'sepia', 'dark'] as const;
export type ReadingTheme = ThemePolarity;

export function readingColors(theme: ReadingTheme) {
  return { paper: theme === 'light' ? colors.light.surface1 : colors[theme].canvas, ink: colors[theme].ink };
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
