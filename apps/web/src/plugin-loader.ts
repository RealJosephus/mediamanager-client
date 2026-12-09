import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin, type RawPluginModuleExports } from '@mediamanager/host-core';
import type { HostCapability, SourcePlugin } from '@mediamanager/plugin-sdk';

const manifestModules = import.meta.glob<Record<string, unknown>>(
  '../../../packages/plugins/*/manifest.json',
  { eager: true, import: 'default' },
);

const entryModules = import.meta.glob<RawPluginModuleExports>(
  '../../../packages/plugins/*/**/*.{mjs,js}',
);

function detectWebHostCapabilities(): ReadonlySet<HostCapability> {
  const caps = new Set<HostCapability>();
  if (typeof WebGL2RenderingContext !== 'undefined') caps.add('webgl2');
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) caps.add('webgpu');
  return caps;
}

/**
 * Dynamically discover installed source plugins from their manifest.json and entry script.
 * Supports nested relative entry paths and enforces requiredHostCapabilities gating.
 */
export function discoverSourcePlugins(availableHostCapabilities: ReadonlySet<HostCapability> = detectWebHostCapabilities()): SourcePlugin[] {
  const raw: RawDiscoveredPlugin[] = [];
  for (const [manifestPath, manifest] of Object.entries(manifestModules)) {
    const entry = typeof manifest?.entry === 'string' ? manifest.entry : '';
    const directory = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);
    const loadModule = entry ? entryModules[directory + entry] : undefined;
    if (!loadModule) continue;
    raw.push({ manifest, loadModule });
  }
  return buildDiscoveredSourcePlugins(raw, { availableHostCapabilities });
}
