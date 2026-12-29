// @ts-check
/** The same window format is available from the library server and from
 * the optional standalone relay. Each source bundles its own declaration.
 * @type {import('../plugin-sdk/src/index.ts').SourceMediaRangeHeaders} */
export const rangeHeaders = Object.freeze({
  windowRange: 'X-Stream-Window-Range',
  rawBytes: 'X-Stream-Raw-Bytes',
  sourceTag: 'X-Stream-Source-ETag',
  sourceModified: 'X-Stream-Source-Last-Modified',
  storageOrigin: 'X-Stream-Storage-Origin',
  tracks: 'X-Stream-Keep-Tracks',
  layout: 'X-Stream-Window-Layout',
  delivery: 'X-Stream-Strip-Mode',
  retainedBytes: 'X-Stream-Retained-Bytes',
  removedBytes: 'X-Stream-Stripped-Bytes',
  removedTracks: 'X-Stream-Stripped-Tracks',
});
