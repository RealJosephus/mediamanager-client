/** Percent offsets are in picture coordinates. Positive moves a track up. */
export interface SubtitleLayout {
  mode: 'auto' | 'split' | 'original' | 'bar';
  lock: 'none' | 'primary' | 'secondary';
  primaryMargin: number;
  secondaryMargin: number;
}

export const defaultSubtitleLayout: SubtitleLayout = Object.freeze({
  mode: 'auto', lock: 'none', primaryMargin: 0, secondaryMargin: 0,
});

export function validSubtitleLayout(value: unknown): value is SubtitleLayout {
  if (!value || typeof value !== 'object') return false;
  const { mode, lock, primaryMargin, secondaryMargin } = value as SubtitleLayout;
  return ['auto', 'original', 'split', 'bar'].includes(mode)
    && ['none', 'primary', 'secondary'].includes(lock)
    && [primaryMargin, secondaryMargin].every(n => Number.isInteger(n) && Math.abs(n) <= 90);
}

export function swapSubtitleLayout(layout: SubtitleLayout): SubtitleLayout {
  return { mode: layout.mode, primaryMargin: layout.secondaryMargin, secondaryMargin: layout.primaryMargin,
    lock: layout.lock === 'none' ? 'none' : layout.lock === 'primary' ? 'secondary' : 'primary' };
}
