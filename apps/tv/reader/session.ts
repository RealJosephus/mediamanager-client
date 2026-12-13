export type Location = { page: number; count: number } | { fraction: number; previous: boolean; next: boolean };
export type ReaderEvent = { kind: 'page'; location: Location; excerpt?: string } | { kind: 'password'; wrong: boolean } | { kind: 'error' };

export { bookProgress, epubPagePosition } from '@mediamanager/app-state/reading';
