export { occupiedRows } from '@mediamanager/app-state/subtitle-rows';

// No cue contents, server identity or renderer handles leave the surface.
export const subtitleRows = new WeakMap<Element, number>();
