import { type ReadingTheme } from '@mediamanager/app-state/reading';
import type { LibraryBook } from '@mediamanager/app-state/library';
import type { Ref } from 'react';
import type { ReaderEvent } from './session';

export interface SurfaceHandle {
  turn(direction: -1 | 1): void;
  paper(theme: ReadingTheme): void;
  unlock(password: string): void;
}
export interface SurfaceProps {
  ref?: Ref<SurfaceHandle>;
  book: LibraryBook;
  initialPaper: ReadingTheme;
  event(value: ReaderEvent): void;
}
export function BookSurface(props: SurfaceProps): React.JSX.Element;
