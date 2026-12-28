import type { SourceMediaRangeHeaders } from '../../packages/plugin-sdk/src/index.ts';

// An independently named set of response fields for a third-party source.
export const rangeHeaders: SourceMediaRangeHeaders = {
  windowRange: 'Test-File-Window-Range',
  rawBytes: 'Test-File-Raw-Bytes',
  sourceTag: 'Test-File-Tag',
  sourceModified: 'Test-File-Modified',
  tracks: 'Test-File-Keep-Tracks',
  layout: 'Test-File-Window-Layout',
  delivery: 'Test-File-Route',
  retainedBytes: 'Test-File-Preserved',
  removedBytes: 'Test-File-Removed',
  removedTracks: 'Test-File-Removed-Tracks',
};
