import { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import { validatePluginManifest } from '@mediamanager/plugin-sdk';
import type { DepthRequest } from './spatial-depth';

// Each request gets a dedicated worker with no playback bridge, library ports or movie buffers.
self.onmessage = async ({ data }: MessageEvent<DepthRequest & { base: string; port: MessagePort }>) => {
  const { base, port, displayAspect, pluginId } = data;
  try {
    const response = await fetch(new URL('catalog.json', base));
    if (!response.ok) throw Error('Missing depth plugin catalog');
    const catalog: unknown[] = await response.json();
    const entries = catalog.flatMap(raw => {
      const checked = validatePluginManifest(raw);
      if (!checked.valid) return [];
      const manifest = checked.manifest;
      if (manifest.slot !== 'spatial-depth' || !manifest.entry) return [];
      const ratio = manifest.sourceAspectRatio;
      if (ratio && !(displayAspect && Math.abs(displayAspect - ratio[0] / ratio[1]) < 0.01)) return [];
      const url = new URL(manifest.id + '/' + manifest.entry.split('/').map(encodeURIComponent).join('/'), base);
      return [{ manifest, loadModule: () => import(/* @vite-ignore */ url.href) }];
    });
    const registry = createPluginRuntimeRegistry(entries, { availableHostCapabilities: new Set(['vulkanFp16']) });
    if (pluginId === undefined) {
      port.postMessage({ value: registry.listPlugins('spatial-depth').filter(p => p.eligible)
        .map(({ id, name, manifest }) => ({ id, name, ...(manifest.uiSchema && { uiSchema: manifest.uiSchema }) })) });
    } else {
      await registry.setPluginEnabled(pluginId, true);
      port.postMessage({ value: await registry.describeSpatialDepth(pluginId, data.values) });
    }
  } catch { port.postMessage({ error: true }); }
};
