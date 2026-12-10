import type { LibraryBook } from '@mediamanager/app-state/library';
import type { Ref } from 'react';
import type { ReaderEvent } from './session';

export interface SurfaceHandle {
  turn(direction: -1 | 1): void;
  unlock(password: string): void;
}
export interface SurfaceProps {
  ref?: Ref<SurfaceHandle>;
  book: LibraryBook;
  event(value: ReaderEvent): void;
}
export function BookSurface(props: SurfaceProps): React.JSX.Element;
