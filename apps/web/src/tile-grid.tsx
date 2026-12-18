import { breakpoints, tileColumns } from '@mediamanager/design-tokens';
import type { CSSProperties, ReactElement } from 'react';

/** Balance the last row like TV, using the space left after the drawer and gutters. */
export function TileGrid({ children, className }: { children: ReactElement[]; className?: string }) {
  if (!children.length) return null;
  const compact = tileColumns(children.length, 0);
  const medium = tileColumns(children.length, breakpoints.medium);
  const large = tileColumns(children.length, breakpoints.expanded);
  return <div className={className ? 'mm-tile-grid ' + className : 'mm-tile-grid'}>
    {children.map((child, i) => <div key={child.key} style={{
      '--compact-cols': compact[i], '--medium-cols': medium[i], '--large-cols': large[i],
    } as CSSProperties}>{child}</div>)}
  </div>;
}
