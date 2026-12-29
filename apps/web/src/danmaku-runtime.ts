import { commentPreferenceKey, readSettings, restoreComments } from '@mediamanager/app-state/danmaku';
import { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import { createMemoryBackend, createScopedStorage, type DanmakuComment, type DanmakuFilterRule, type DanmakuFingerprint,
  type DanmakuMatch, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { playbackPluginStorage, type LibraryPersistence } from '@mediamanager/sqlite-engine';
import { detectWebHostCapabilities, discoverPluginEntries, providesPluginMethod } from './plugin-loader';
import type { libraryServicesFromPort } from './library-host-port';
import { mediaFingerprint } from './danmaku-fingerprint';
import { createVideoMaskRuntime } from './video-mask-plugins';

export function createDanmakuRuntime(store?: LibraryPersistence, fetchSource?: ReturnType<typeof libraryServicesFromPort>['fetchSource'],
  playbackGrant?: (id: string) => AbortSignal) {
  const memory = createMemoryBackend();
  const scopedStorage = (id: string, slot: string) => store ? playbackPluginStorage(store, id, slot) : createScopedStorage(memory, id, slot);
  const registry = createPluginRuntimeRegistry(discoverPluginEntries(), {
    availableHostCapabilities: detectWebHostCapabilities(!!fetchSource), scopedStorage, fetchSource, playbackGrant,
  });
  let active: { plugin: string; scope: string; signal?: AbortSignal } | undefined;
  function requireCurrent(session = active) {
    if (!session || active !== session || session.signal?.aborted) throw new Error('closed');
    return session;
  }
  let loaded: readonly DanmakuComment[] = [];
  return {
    ...createVideoMaskRuntime(scopedStorage, playbackGrant),
    listDanmakuPlugins: () => registry.listPlugins('danmaku').filter(entry => entry.eligible)
      .map(entry => ({ ...entry, canFindMatches: providesPluginMethod(entry.id, 'findDanmakuMatches') })),
    async activateDanmaku(id: string, instance: string): Promise<SourcePluginFieldValues> {
      if (!registry.listPlugins('danmaku').some(entry => entry.id === id && entry.eligible)) throw new Error('unsupported');
      const previous = active, next = { plugin: id, scope: instance, signal: playbackGrant?.(id) };
      active = next;
      loaded = [];
      if (previous) await registry.setPluginEnabled(previous.plugin, false);
      requireCurrent(next);
      await registry.setPluginEnabled(id, true);
      requireCurrent(next);
      const saved = await scopedStorage(id, instance).get('connection').catch(() => null);
      requireCurrent(next);
      if (saved) {
        try {
          const fields = JSON.parse(saved);
          if (fields && typeof fields === 'object' && !Array.isArray(fields)) return fields;
        } catch { /* A damaged preference should not prevent opening a local XML file. */ }
      }
      return {};
    },
    async commentSettings() {
      const session = requireCurrent();
      const raw = await scopedStorage(session.plugin, session.scope).get(commentPreferenceKey);
      requireCurrent(session);
      return restoreComments(raw);
    },
    async saveCommentSettings(data: string) {
      const { plugin, scope } = requireCurrent();
      if (!store) throw new Error('unavailable');
      await scopedStorage(plugin, scope).set(commentPreferenceKey, JSON.stringify(readSettings(JSON.parse(data))));
    },
    async findDanmaku(fp: DanmakuFingerprint, values: SourcePluginFieldValues, method: 'match' | 'search', media?: Blob) {
      const session = requireCurrent();
      const fingerprint = media && method === 'match' ? { ...fp, prefixMd5: await mediaFingerprint(media), fileSizeBytes: fp.fileSizeBytes ?? media.size } : fp;
      const { plugin, scope } = requireCurrent(session);
      const matches = await registry.findDanmakuMatches(plugin, fingerprint, values, method, scope);
      requireCurrent(session);
      await scopedStorage(plugin, scope).set('connection', JSON.stringify(values)).catch(() => {});
      requireCurrent(session);
      return matches;
    },
    async loadDanmaku(fp: DanmakuFingerprint, values: SourcePluginFieldValues, rules: readonly DanmakuFilterRule[],
      match?: DanmakuMatch, sidecar?: Blob, media?: Blob) {
      if (sidecar && sidecar.size > 16 * 1024 * 1024) throw new Error('size');
      const session = requireCurrent();
      const fingerprint = sidecar ? { ...fp, sidecarXmlText: await sidecar.text() }
        : media ? { ...fp, prefixMd5: await mediaFingerprint(media), fileSizeBytes: fp.fileSizeBytes ?? media.size } : fp;
      const { plugin, scope } = requireCurrent(session);
      const timeline = await registry.fetchDanmaku(plugin, fingerprint, values, undefined, scope, match);
      requireCurrent(session);
      const visible = await registry.filterDanmaku(plugin, timeline, rules);
      requireCurrent(session);
      if (!match && fingerprint.sidecarXmlText === undefined) {
        await scopedStorage(plugin, scope).set('connection', JSON.stringify(values)).catch(() => {});
        requireCurrent(session);
      }
      loaded = timeline;
      return { timeline, visible };
    },
    filterDanmaku(rules: readonly DanmakuFilterRule[], timeline = loaded) {
      const { plugin } = requireCurrent();
      loaded = timeline;
      return registry.filterDanmaku(plugin, timeline, rules);
    },
  };
}
