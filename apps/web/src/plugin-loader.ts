import { buildDiscoveredSourcePlugins, type RawDiscoveredPlugin, type RawPluginModuleExports } from '@mediamanager/host-core';
import type { HostCapability, SourcePlugin } from '@mediamanager/plugin-sdk';

const manifestModules = import.meta.glob<Record<string, unknown>>(
  '../../../packages/plugins/*/manifest.json',
  { eager: true, import: 'default' },
);

declare const __MM_PROGRAMS__: Record<string, { file: string; exports: readonly string[] }>;

export function detectWebHostCapabilities(): ReadonlySet<HostCapability> {
  const caps = new Set<HostCapability>();
  if (typeof WebGL2RenderingContext !== 'undefined') caps.add('webgl2');
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) caps.add('webgpu');
  return caps;
}

/** Keep executable entries lazy. The registry validates manifests and gates each slot. */
export function discoverPluginEntries(): RawDiscoveredPlugin[] {
  const raw: RawDiscoveredPlugin[] = [];
  for (const manifest of Object.values(manifestModules)) {
    const program = typeof manifest?.id === 'string' ? __MM_PROGRAMS__[manifest.id] : undefined;
    if (!program?.file) continue;
    const url = new URL('../' + program.file, import.meta.url);
    const loadModule = (): Promise<RawPluginModuleExports> => import(/* @vite-ignore */ url.href);
    raw.push({ manifest, loadModule });
  }
  return raw;
}

export function discoverSourcePlugins(availableHostCapabilities: ReadonlySet<HostCapability> = detectWebHostCapabilities()): SourcePlugin[] {
  return buildDiscoveredSourcePlugins(discoverPluginEntries(), { availableHostCapabilities });
}
