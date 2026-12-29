import { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import { validatePluginManifest } from '@mediamanager/plugin-sdk';
import { providerChannel } from './provider-channel';
import { providerStorage, restrictProvider } from './provider-environment';
import type { DepthRequest } from './spatial-depth';

declare const __MM_PROVIDER_IDS__: readonly string[];

// Each request gets a dedicated worker with no playback bridge, library ports or movie buffers.
self.onmessage = async ({ data }: MessageEvent<DepthRequest & { base: string; port: MessagePort; storagePort: MessagePort }>) => {
  const { base, port, displayAspect, pluginId } = data;
  try {
    const response = await fetch(new URL('catalog.json', base), { redirect: 'error' });
    if (!response.ok) throw Error('Missing depth plugin catalog');
    const catalog: unknown[] = await response.json();
    self.onmessage = null;
    const services = providerChannel(data.storagePort, async () => { throw Error('unsupported'); },
      () => port.postMessage({ error: true }));
    const storage = providerStorage(services.call);
    // Model downloads and GPU imports are host operations. The descriptor needs no network access.
    restrictProvider();
    // Depth packages have a separate asset catalog, but share the same namespace
    // for preferences and storage as every other provider and workspace.
    const seen = new Set(__MM_PROVIDER_IDS__);
    const collisions = new Set<string>();
    const entries = catalog.flatMap(raw => {
      const checked = validatePluginManifest(raw);
      if (!checked.valid) return [];
      const manifest = checked.manifest;
      if (seen.has(manifest.id)) { collisions.add(manifest.id); return []; }
      seen.add(manifest.id);
      if (manifest.slot !== 'spatial-depth' || !manifest.entry) return [];
      const ratio = manifest.sourceAspectRatio;
      if (ratio && !(displayAspect && Math.abs(displayAspect - ratio[0] / ratio[1]) < 0.01)) return [];
      const url = new URL(manifest.id + '/' + manifest.entry.split('/').map(encodeURIComponent).join('/'), base);
      return [{ manifest, loadModule: () => import(/* @vite-ignore */ url.href) }];
    }).filter(({ manifest }) => !collisions.has(manifest.id));
    const registry = createPluginRuntimeRegistry(entries, {
      availableHostCapabilities: new Set(['vulkanFp16']),
      scopedStorage(id) { if (id !== pluginId) throw Error('forbidden'); return storage; },
    });
    if (pluginId === undefined) {
      port.postMessage({ value: registry.listPlugins('spatial-depth').filter(p => p.eligible)
        .map(({ id, name, manifest }) => ({ id, name, localizedNames: manifest.localizedNames, ...(manifest.uiSchema && { uiSchema: manifest.uiSchema }) })) });
    } else {
      const selected = registry.listPlugins('spatial-depth').find(item => item.id === pluginId && item.eligible);
      if (!selected) throw Error('Unsupported depth plugin');
      // The host may persist an on-demand selection only after the current catalog,
      // output geometry and required capabilities have been checked, before import.
      await services.call('activate', selected.manifest);
      await registry.setPluginEnabled(pluginId, true);
      port.postMessage({ value: await registry.describeSpatialDepth(pluginId, data.values) });
    }
  } catch { port.postMessage({ error: true }); }
};
