import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin } from '@mediamanager/host-core';
import type { SourcePlugin } from '@mediamanager/plugin-sdk';

const manifestModules = import.meta.glob<Record<string, unknown>>(
  '../../../packages/plugins/*/manifest.json',
  { eager: true, import: 'default' },
);

const entryModules = import.meta.glob<{ connectSource?: SourcePlugin['connect'] }>(
  '../../../packages/plugins/*/*.{mjs,js}',
);

/**
 * Dynamically discover installed source plugins from their manifest.json and entry script.
 * Zero plugin names or protocol paths are hardcoded in the host.
 */
export function discoverSourcePlugins(): SourcePlugin[] {
  const raw: RawDiscoveredPlugin[] = [];
  for (const [manifestPath, manifest] of Object.entries(manifestModules)) {
    const entry = typeof manifest?.entry === 'string' ? manifest.entry : '';
    const directory = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);
    const loadModule = entry ? entryModules[directory + entry] : undefined;
    if (!loadModule) continue;
    raw.push({ manifest, loadModule });
  }
  return buildDiscoveredSourcePlugins(raw);
}
