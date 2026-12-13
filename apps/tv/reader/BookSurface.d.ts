import type { LibraryBook } from '@mediamanager/app-state/library';
import type { Ref } from 'react';
import type { ReaderDisplay, ReaderGo, ReaderEvent } from './session';

export interface SurfaceHandle {
  turn(direction: -1 | 1): void;
  configure(display: ReaderDisplay): void;
  go(target: ReaderGo): void;
  unlock(password: string): void;
}
export interface SurfaceProps {
  ref?: Ref<SurfaceHandle>;
  book: LibraryBook;
  initialDisplay: ReaderDisplay;
  event(value: ReaderEvent): void;
}
export function BookSurface(props: SurfaceProps): React.JSX.Element;
