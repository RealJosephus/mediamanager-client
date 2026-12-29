// @ts-check

// UserUpdated carries a full account on Jellyfin, including policy changes.
// Only relay invalidations. Account data comes from the authenticated API.
export const invalidationTypes = /** @type {const} */ ({
  LibraryChanged: 'catalog', UserDataChanged: 'user-state',
  UserUpdated: 'configuration-changed', UserConfigurationUpdated: 'configuration-changed',
  UserPolicyUpdated: 'configuration-changed', ServerConfigurationUpdated: 'configuration-changed',
  // Depending on the recorder, a cancellation can carry a provider ID instead
  // of the public timer ID. The authenticated guide remains authoritative.
  TimerCreated: 'recordings-changed', TimerCancelled: 'recordings-changed',
  SeriesTimerCreated: 'recordings-changed', SeriesTimerCancelled: 'recordings-changed',
  RecordingStarted: 'recordings-changed', RecordingEnded: 'recordings-changed',
});
