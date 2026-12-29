import type { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import type { WebViewportMatchRule } from '@mediamanager/plugin-sdk';

type Registry = ReturnType<typeof createPluginRuntimeRegistry>;
export type PluginGrantState = readonly [pluginId: string, enabled: boolean | null, revision: number];

/** Once injected, page scripts cannot be detached safely. Retire the entire viewport
 * when any contributing activation ends, even if the package is enabled again. */
export function workspaceGrant(registry: Registry, pluginId: string, owner: AbortSignal) {
  const entries = registry.listPlugins('workspace');
  const workspace = entries.find(item => item.id === pluginId && item.enabled);
  if (!workspace) throw Error('Workspace unavailable');
  const lifetime = new AbortController();
  const participants = [workspace];
  const rules: WebViewportMatchRule[] = [];
  const assets = new Map<string, () => Promise<string>>();
  if (registry.browserWorkspace(pluginId) === pluginId) {
    for (const site of entries) {
      if (!site.enabled) continue;
      const start = rules.length;
      for (const rule of site.manifest.webMatches ?? []) {
        if (!rule.playerAdapter || !rule.mediaHosts?.length) continue;
        const path = (name: string) => {
          const key = site.id + '/' + name;
          assets.set(key, () => registry.readPluginTextAsset(site.id, name));
          return key;
        };
        // Share the adapter, never the site's browsing scripts, entry point or auth probe.
        const playerAdapter = path(rule.playerAdapter);
        rules.push({ ...rule, playerAdapter, jsAssets: [playerAdapter], cssAssets: rule.cssAssets?.map(path) });
      }
      if (rules.length > start) participants.push(site);
    }
  }
  const ids = participants.map(item => item.id);
  const signal = AbortSignal.any([owner, lifetime.signal, ...ids.map(id => registry.workspaceLifetime(id))]);
  let revisions: number[] | undefined;
  return {
    signal, rules,
    close() { lifetime.abort(); },
    async read(key: string) {
      signal.throwIfAborted();
      const asset = assets.get(key);
      if (!asset) throw Error('forbidden');
      const source = await asset();
      signal.throwIfAborted();
      return source;
    },
    // Independent desktop processes do not necessarily share a browser event bus.
    // Read a single snapshot of just this stage's owners, before opening and while live.
    async verify(load: (ids: readonly string[]) => Promise<readonly PluginGrantState[]>) {
      signal.throwIfAborted();
      try {
        const states = await load(ids);
        if (states.length !== participants.length) throw Error('Incomplete workspace grants');
        const current = states.map(([id, enabled, revision], index) => {
          const item = participants[index]!;
          if (id !== item.id || !(enabled === true || (enabled === null && item.defaultEnabled)) || !Number.isSafeInteger(revision)
            || revision < 0 || (revisions && revisions[index] !== revision)) throw Error('Workspace grant revoked');
          return revision;
        });
        signal.throwIfAborted();
        revisions = current;
      } catch (reason) { lifetime.abort(); throw reason; }
    },
  };
}
