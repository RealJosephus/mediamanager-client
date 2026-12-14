import { usePreference, type PreferenceStore } from '@mediamanager/app-state/preferences';
import { resolvedUiLocale } from '@mediamanager/i18n';
import { useMemo } from 'react';
import type { LibraryHost } from './library-host-port';
import { openPluginWorker } from './library-source';

export function useDanmakuPreference(source?: PreferenceStore, host?: LibraryHost) {
  const store = useMemo<PreferenceStore>(() => source ?? (host ? {
    readPreference: name => host.storage({ operation: 'readPreference', name }) as Promise<string | null>,
    async writePreference(name, value) { await host.storage({ operation: 'writePreference', name, value }); },
  } : {
    // Local file playback has no library session. Don't leave a worker running when comments are off.
    async readPreference(name) {
      const worker = openPluginWorker();
      try { return await worker.call('readPreference', name); } finally { worker.close(); }
    },
    async writePreference(name, value) {
      const worker = openPluginWorker();
      try { await worker.call('writePreference', name, value); } finally { worker.close(); }
    },
  }), [source, host]);
  return usePreference(store, 'danmaku_enabled', resolvedUiLocale().split('-')[0] === 'zh' ? 'true' : 'false');
}
