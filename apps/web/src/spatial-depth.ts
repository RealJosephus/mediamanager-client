import type { SourcePluginFieldValues, SpatialDepthDescriptor, UiSchemaDocument } from '@mediamanager/plugin-sdk';

import type { LibraryHost } from './library-host-port';
import { providerChannel } from './provider-channel';

interface DepthScope { host?: LibraryHost; slotId?: string }
export interface DepthRequest { displayAspect?: number; pluginId?: string; values?: SourcePluginFieldValues }
export interface DepthChoice { id: string; name: string; uiSchema?: UiSchemaDocument }

export function queryDepth(request: DepthRequest & { pluginId: string }, signal: AbortSignal, scope?: DepthScope): Promise<SpatialDepthDescriptor>;
export function queryDepth(request: DepthRequest & { pluginId?: undefined }, signal: AbortSignal, scope?: DepthScope): Promise<DepthChoice[]>;
export async function queryDepth(request: DepthRequest, signal: AbortSignal, { host, slotId = 'local' }: DepthScope = {}) {
  const states = async () => new Map(await host?.storage({ operation: 'pluginEnabledStates' }) as [string, boolean][] | undefined);
  const saved = await states();
  if (host && request.pluginId) {
    if (saved.get(request.pluginId) === false) throw Error('forbidden');
    if (!saved.has(request.pluginId)) {
      await host.storage({ operation: 'setPluginEnabled', pluginId: request.pluginId, enabled: true, onlyIfUnset: true });
      if ((await states()).get(request.pluginId) === false) throw Error('forbidden');
    }
  }
  return new Promise<SpatialDepthDescriptor | DepthChoice[]>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./spatial-depth-worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    const services = new MessageChannel();
    let linked: Promise<unknown> | undefined;
    const storage = providerChannel(services.port1, async (operation, [key, value]) => {
      const pluginId = request.pluginId;
      if (!host || !pluginId) throw Error('forbidden');
      const requireConnection = slotId !== 'local';
      if (requireConnection) {
        linked ??= host.storage({ operation: 'linkPlaybackPlugin', pluginId, slotId });
        if (await linked !== true || signal.aborted) throw Error('closed');
      }
      if (operation === 'listKeys') return host.storage({ operation, pluginId, slotId });
      if (typeof key !== 'string') throw Error('forbidden');
      if (operation === 'get' || operation === 'delete') return host.storage({ operation, pluginId, slotId, key });
      if (operation === 'set' && typeof value === 'string') {
        return host.storage({ operation, pluginId, slotId, key, value, requireConnection, updatedAt: Date.now() });
      }
      throw Error('forbidden');
    }, failed);
    function close() {
      storage.close();
      clearTimeout(timer);
      signal.removeEventListener('abort', failed);
      port1.close();
      worker.terminate();
    }
    function failed() { close(); reject(Error('Could not open the depth plugin')); }
    const timer = setTimeout(failed, 15000);
    signal.addEventListener('abort', failed, { once: true });
    worker.onerror = failed;
    port1.onmessageerror = failed;
    port1.onmessage = ({ data }) => {
      if (data.error) { failed(); return; }
      close();
      resolve(request.pluginId ? data.value : (data.value as DepthChoice[]).filter(p => saved.get(p.id) !== false));
    };
    worker.postMessage({ ...request, base: new URL('spatial-depth/', document.baseURI).href, port: port2, storagePort: services.port2 }, [port2, services.port2]);
  });
}
