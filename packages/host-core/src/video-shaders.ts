import { defaultValuesForSchema, pluginInputValues, type HostCapability, type SourcePluginFieldValues, type UiSchemaDocument,
  type VideoShaderPassDescriptor, type VideoShaderStage } from '@mediamanager/plugin-sdk';
import { createPluginRuntimeRegistry, type PluginRuntimeRegistryOptions, type RawDiscoveredPlugin } from './index.ts';

export type ShaderTier = VideoShaderPassDescriptor['tier'];
export type ShaderBackend = 'webgpu' | 'mpv';
export interface ShaderProvider { id: string; name: string; localizedNames?: Readonly<Record<string, string>>; uiSchema?: UiSchemaDocument }
export interface ShaderPlan {
  localizedNames?: Readonly<Record<string, string>>;
  pluginId: string;
  id: string;
  name: string;
  tier: ShaderTier;
  stages: readonly VideoShaderStage[];
  glsl: readonly string[];
}

/** Unidentified hardware never qualifies for the desktop-only tier. */
export function shaderHardwareTier(adapter: string, desktop: boolean, constrained: boolean): ShaderTier {
  if (constrained || !adapter.trim() || /swiftshader|llvmpipe|lavapipe|software|basic render/i.test(adapter)) return 'fast';
  const discrete = /nvidia(?!.*tegra)|geforce|quadro|radeon (?:pro [wv]|rx (?:[456]\d{2}\b|[56789]\d{3}|vega (?:56|64)))|intel.*arc [ab]\d{3}/i;
  if (/\bapple m\d+\b/i.test(adapter) || (desktop && (discrete.test(adapter) || /^\s*apple\b/i.test(adapter)))) return 'hq';
  return 'medium';
}

const rank = { fast: 0, medium: 1, hq: 2 };
export function supportsShaderTier(available: ShaderTier, required: ShaderTier) {
  return rank[available] >= rank[required];
}
export function createVideoShaderCatalog(entries: readonly RawDiscoveredPlugin[], backend: ShaderBackend, hostCaps: ReadonlySet<HostCapability>,
  options: Pick<PluginRuntimeRegistryOptions, 'scopedStorage' | 'appVersion' | 'locale' | 'playbackGrant'> = {}) {
  const capabilities = new Set(hostCaps);
  capabilities.add('videoShader');
  const registry = createPluginRuntimeRegistry(entries.filter(e => !!e.loadModule), { ...options, availableHostCapabilities: capabilities });
  const providers = registry.listPlugins('video-shader').filter(p => p.eligible);
  return {
    close: registry.disposeAll,
    providers: providers.map(({ id, name, manifest }): ShaderProvider => ({ id, name,
      ...(manifest.localizedNames && { localizedNames: manifest.localizedNames }),
      ...(manifest.uiSchema && { uiSchema: manifest.uiSchema }) })),
    async passes(id: string, tier: ShaderTier, values?: SourcePluginFieldValues, instanceSlotId?: string): Promise<ShaderPlan[]> {
      const provider = providers.find(p => p.id === id);
      if (!provider || !Object.hasOwn(rank, tier)) throw new Error('Unavailable shader provider');
      await registry.setPluginEnabled(id, true);
      const schema = provider.manifest.uiSchema;
      const descriptors = await registry.listVideoShaderPasses(id, pluginInputValues(schema, values ?? defaultValuesForSchema(schema)), instanceSlotId);
      const assets = new Set(provider.manifest.assets);
      const declared = (path: string, ext: string) => typeof path === 'string' && path.endsWith(ext) && assets.has(path);
      const plans: ShaderPlan[] = [];
      for (const pass of descriptors) {
        if (!pass || typeof pass.id !== 'string' || !pass.id || typeof pass.name !== 'string' || !pass.name
          || !Object.hasOwn(rank, pass.tier) || rank[pass.tier] > rank[tier]
          || (pass.desktopOnly && tier !== 'hq') || plans.some(p => p.id === pass.id)) continue;
        const glsl = pass.glslAssets ?? (pass.glslAsset ? [pass.glslAsset] : []);
        const stages = pass.stages ?? (pass.wgslAsset ? [{ asset: pass.wgslAsset, inputs: ['source'], scale: pass.scaleFactor ?? 1, pixelsPerInvocation: 1 }] : []);
        if (backend === 'mpv') {
          if (!Array.isArray(glsl) || !glsl.length || glsl.length > 16 || !glsl.every(path => declared(path, '.glsl'))) continue;
        } else if (!Array.isArray(stages) || !stages.length || stages.length > 64 || !stages.every((s, i) =>
          s && declared(s.asset, '.wgsl') && [1, 2].includes(s.scale ?? 1) && [1, 2].includes(s.pixelsPerInvocation ?? 1)
          && Array.isArray(s.inputs) && s.inputs.length > 0 && s.inputs.length <= 18
          && s.inputs.every((v: unknown) => v === 'source' || v === 'sampler' || v === 'frame'
            || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < i)))) continue;
        plans.push({ id: pass.id, name: pass.name, pluginId: id, tier: pass.desktopOnly ? 'hq' : pass.tier,
          ...(pass.localizedNames && { localizedNames: pass.localizedNames }),
          stages: backend === 'webgpu' ? stages as readonly VideoShaderStage[] : [], glsl: backend === 'mpv' ? glsl : [] });
      }
      return plans;
    },
  };
}
