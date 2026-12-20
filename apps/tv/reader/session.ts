import type { Chapter, ReadingDirection, ReadingPhase, ReadingTheme } from '@mediamanager/app-state/reading';

export type ReaderDisplay = { paper: ReadingTheme; paired: boolean; direction?: ReadingDirection; cjk?: string };
export type ReaderGo = { kind: 'page' | 'fraction' | 'chapter'; value: number };
export type Location = { page: number; count: number } | { fraction: number; previous: boolean; next: boolean };
export type ReaderEvent = { kind: 'page'; location: Location; excerpt?: string } | { kind: 'password'; wrong: boolean }
  | { kind: 'error'; limit?: boolean; stage?: 'transport' | 'range' | 'version' | 'layout' | 'limit' | 'reader' }
  | { kind: 'contents'; entries: Chapter[]; append?: boolean; direction?: ReadingDirection }
  | { kind: 'phase'; value: ReadingPhase };

export { bookProgress, epubPagePosition } from '@mediamanager/app-state/reading';
