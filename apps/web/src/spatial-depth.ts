import type { SourcePluginFieldValues, SpatialDepthDescriptor, UiSchemaDocument } from '@mediamanager/plugin-sdk';

export interface DepthRequest { displayAspect?: number; pluginId?: string; values?: SourcePluginFieldValues }
export interface DepthChoice { id: string; name: string; uiSchema?: UiSchemaDocument }

export function queryDepth(request: DepthRequest & { pluginId: string }, signal: AbortSignal): Promise<SpatialDepthDescriptor>;
export function queryDepth(request: DepthRequest & { pluginId?: undefined }, signal: AbortSignal): Promise<DepthChoice[]>;
export function queryDepth(request: DepthRequest, signal: AbortSignal) {
  return new Promise<SpatialDepthDescriptor | DepthChoice[]>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./spatial-depth-worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    function close() {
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
      resolve(data.value);
    };
    worker.postMessage({ ...request, base: new URL('spatial-depth/', document.baseURI).href, port: port2 }, [port2]);
  });
}
