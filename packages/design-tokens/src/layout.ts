export const breakpoints = { medium: 640, expanded: 1024, dockable: 1280, wide: 1440 } as const;

export const chrome = {
  topBar: 48, webSubBar: 44, readerBar: 52, brandCapsule: 34,
  peerWidthExpanded: 130, peerWidthCompact: 98,
  compactBar: 48, mediumBar: 56, globalBar: 64, bottomBar: 56, drawer: 240,
  playerDrawer: 360, miniPlayer: 58, tvRail: 72, touchTarget: 44, spatialTarget: 48,
} as const;

export type CardShape = 'poster' | 'landscape' | 'square' | 'banner';

// Offset from the lower left. Keep the two original marks in place, then grow out
// along both axes. The far corner always stands for the remaining sources.
const sourceCells = [[0, 0], [0, 1], [1, 0], [1, 1], [0, 2], [2, 0], [1, 2], [2, 1], [2, 2]] as const;
export function sourceBadgeCells(count: number) {
  return sourceCells.slice(0, count).map(([x, y], index) => ({
    x, y, delay: Math.max(0, x + y - 1) * 38, more: index === sourceCells.length - 1,
  }));
}

/** Give each item the number of equal-width columns in its own row. */
export function tileColumns(count: number, width: number, television = false): number[] {
  if (!count) return [];
  const maximum = television ? 5 : width < breakpoints.medium ? 2 : width < breakpoints.expanded ? 4 : 6;
  const rows = Math.ceil(count / maximum);
  const short = Math.floor(count / rows);
  const longItems = (count % rows) * (short + 1);
  return Array.from({ length: count }, (_, index) => index < longItems ? short + 1 : short);
}

export function viewportClass(width: number) {
  if (width < breakpoints.medium) return 'compact';
  if (width < breakpoints.expanded) return 'medium';
  return width < breakpoints.wide ? 'expanded' : 'wide';
}

// Each tuple holds minimum count, maximum count and target width in logical pixels.
const grids = {
  compact: { gap: 12, padding: 20, poster: [2, 3, 104], landscape: [1, 2, 144], square: [2, 3, 104], banner: [1, 2, 240] },
  medium: { gap: 16, padding: 32, poster: [4, 5, 128], landscape: [2, 3, 272], square: [4, 5, 128], banner: [2, 3, 304] },
  expanded: { gap: 20, padding: 64, poster: [6, 7, 144], landscape: [3, 4, 272], square: [5, 6, 164], banner: [3, 4, 304] },
  wide: { gap: 20, padding: 64, poster: [8, 10, 144], landscape: [4, 6, 292], square: [7, 9, 164], banner: [4, 6, 312] },
} as const;

export function mediaGrid(width: number, shape: CardShape, options: {
  television?: boolean; pinned?: boolean; safeInsets?: number; indexRail?: number; adjust?: -1 | 0 | 1;
} = {}) {
  const size = viewportClass(width);
  const { gap, padding, [shape]: [min, max, target] } = grids[size];
  if (options.television) {
    const columns = { poster: 6, landscape: 4, square: 5, banner: 4 }[shape];
    const available = width - 2 * 68 - chrome.tvRail;
    return { columns, columnWidth: (available - (columns - 1) * 20) / columns, gap: 20, padding: 68, indexRail: 0 };
  }
  const docked = options.pinned && width >= breakpoints.dockable;
  const offset = docked && shape === 'poster' ? 1 : 0;
  const available = Math.max(0, width - padding * 2 - (options.safeInsets ?? 0) - (docked ? chrome.drawer : 0));
  let indexRail = options.indexRail ?? 0;
  const adjust = options.adjust ?? 0;
  const minCard = adjust > 0 ? 76 : 96;
  function count() {
    const fit = size === 'compact' && shape === 'poster' ? (width < 380 ? 2 : 3)
      : Math.floor((available - indexRail + gap) / (target + gap));
    const base = Math.min(max - offset, Math.max(min - offset, fit));
    return Math.max(1, base + adjust);
  }
  let columns = count();
  if (indexRail && available - indexRail + gap < columns * (minCard + gap)) {
    indexRail = 0;
    columns = count();
  }
  columns = Math.max(1, Math.min(columns, Math.floor((available - indexRail + gap) / (minCard + gap))));
  return { columns, columnWidth: (available - indexRail - (columns - 1) * gap) / columns, gap, padding, indexRail };
}
