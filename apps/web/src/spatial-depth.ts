import type { SourcePluginFieldValues, SpatialDepthDescriptor, UiSchemaDocument } from '@mediamanager/plugin-sdk';
import { playbackPluginStorage } from '@mediamanager/sqlite-engine';

import { hostPluginStorage, type LibraryHost } from './library-host-port';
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
    let closed = false;
    const settings = host && request.pluginId && playbackPluginStorage(hostPluginStorage(async command => {
      if (closed || signal.aborted) throw Error('closed');
      return host.storage(command);
    }), request.pluginId, slotId);
    const storage = providerChannel(services.port1, async (operation, [key, value]) => {
      if (!settings) throw Error('forbidden');
      if (operation === 'listKeys') return settings.listKeys();
      if (typeof key !== 'string') throw Error('forbidden');
      if (operation === 'get' || operation === 'delete') return settings[operation](key);
      if (operation === 'set' && typeof value === 'string') return settings.set(key, value);
      throw Error('forbidden');
    }, failed);
    function close() {
      closed = true;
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
