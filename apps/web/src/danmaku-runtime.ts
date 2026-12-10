import { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import { createMemoryBackend, createScopedStorage, type DanmakuComment, type DanmakuFilterRule, type DanmakuFingerprint,
  type DanmakuMatch, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import type { LibraryPersistence } from '@mediamanager/sqlite-engine';
import { detectWebHostCapabilities, discoverPluginEntries } from './plugin-loader';
import type { libraryServicesFromPort } from './library-host-port';
import { mediaFingerprint } from './danmaku-fingerprint';
import { createVideoMaskRuntime } from './video-mask-plugins';

export function createDanmakuRuntime(store?: LibraryPersistence, fetchSource?: ReturnType<typeof libraryServicesFromPort>['fetchSource']) {
  const memory = createMemoryBackend();
  const scopedStorage = (id: string, slot: string) => store?.scopedPluginStorage(id, slot) ?? createScopedStorage(memory, id, slot);
  const registry = createPluginRuntimeRegistry(discoverPluginEntries(), {
    availableHostCapabilities: detectWebHostCapabilities(), scopedStorage, fetchSource,
  });
  let plugin = '', scope = '';
  let loaded: readonly DanmakuComment[] = [];
  return {
    ...createVideoMaskRuntime(scopedStorage),
    listDanmakuPlugins: () => registry.listPlugins('danmaku').filter(entry => entry.eligible),
    async activateDanmaku(id: string, instance: string): Promise<SourcePluginFieldValues> {
      if (!registry.listPlugins('danmaku').some(entry => entry.id === id)) throw new Error('unsupported');
      if (plugin) await registry.setPluginEnabled(plugin, false);
      await registry.setPluginEnabled(id, true);
      plugin = id;
      scope = instance;
      loaded = [];
      const saved = await scopedStorage(id, instance).get('connection').catch(() => null);
      if (saved) {
        try {
          const fields = JSON.parse(saved);
          if (fields && typeof fields === 'object' && !Array.isArray(fields)) return fields;
        } catch { /* A damaged preference should not prevent opening a local XML file. */ }
      }
      return {};
    },
    async findDanmaku(fp: DanmakuFingerprint, values: SourcePluginFieldValues, method: 'match' | 'search', media?: Blob) {
      const fingerprint = media && method === 'match' ? { ...fp, prefixMd5: await mediaFingerprint(media), fileSizeBytes: fp.fileSizeBytes ?? media.size } : fp;
      const matches = await registry.findDanmakuMatches(plugin, fingerprint, values, method, scope);
      await scopedStorage(plugin, scope).set('connection', JSON.stringify(values)).catch(() => {});
      return matches;
    },
    async loadDanmaku(fp: DanmakuFingerprint, values: SourcePluginFieldValues, rules: readonly DanmakuFilterRule[],
      match?: DanmakuMatch, sidecar?: Blob) {
      if (sidecar && sidecar.size > 16 * 1024 * 1024) throw new Error('size');
      const fingerprint = sidecar ? { ...fp, sidecarXmlText: await sidecar.text() } : fp;
      const timeline = await registry.fetchDanmaku(plugin, fingerprint, values, undefined, scope, match);
      const visible = await registry.filterDanmaku(plugin, timeline, rules);
      loaded = timeline;
      return { timeline, visible };
    },
    filterDanmaku(rules: readonly DanmakuFilterRule[], timeline = loaded) {
      loaded = timeline;
      return registry.filterDanmaku(plugin, timeline, rules);
    },
  };
}
