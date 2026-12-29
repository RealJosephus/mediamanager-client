import { createPluginRuntimeRegistry, type PluginRuntimeRegistryOptions } from '@mediamanager/host-core';
import type { SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { detectWebHostCapabilities, discoverPluginEntries } from './plugin-loader';
import { maskPlan } from './video-mask-plan';

/** Runs plugin code in the library worker, which never receives images or GPU handles. */
export function createVideoMaskRuntime(scopedStorage: PluginRuntimeRegistryOptions['scopedStorage'],
  playbackGrant?: PluginRuntimeRegistryOptions['playbackGrant']) {
  let registry: ReturnType<typeof createPluginRuntimeRegistry> | undefined;
  let selected: string | undefined, revision = 0;
  return {
    listVideoMasks(gpuAvailable: boolean) {
      const caps = new Set(detectWebHostCapabilities());
      if (gpuAvailable) caps.add('tfliteGpu');
      revision++;
      void registry?.disposeAll();
      registry = gpuAvailable ? createPluginRuntimeRegistry(discoverPluginEntries(), { availableHostCapabilities: caps, scopedStorage, playbackGrant }) : undefined;
      selected = undefined;
      return registry?.listPlugins('video-mask').filter(item => item.eligible) ?? [];
    },
    async configureVideoMask(id: string | null, values: SourcePluginFieldValues, instance: string) {
      const current = registry, generation = ++revision, previous = selected;
      const grant = id ? playbackGrant?.(id) : undefined;
      selected = undefined;
      if (previous && current) await current.setPluginEnabled(previous, false);
      if (!id || generation !== revision) return null;
      grant?.throwIfAborted();
      const entry = current?.listPlugins('video-mask').find(item => item.id === id && item.eligible);
      if (!entry || !current) throw new Error('unsupported');
      selected = id;
      try {
        await current.setPluginEnabled(id, true);
        const descriptor = await current.describeVideoMask(id, values, instance);
        return generation === revision ? maskPlan(entry.manifest, descriptor) : null;
      } catch (reason) {
        if (generation === revision) {
          selected = undefined;
          await current.setPluginEnabled(id, false);
        }
        throw reason;
      }
    },
  };
}
