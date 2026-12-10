let calls = 0;
export function listPlaybackFilters() {
  return [{ id: 'scale', name: 'Heap ' + ++calls, group: 'Scaling', operation: { kind: 'resample', kernel: 'mitchell' } }];
}
