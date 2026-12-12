import type { ProviderRequest, ProviderStart } from './provider-channel';

// The window owns the workers even on engines without nested worker support.
// It never forwards library credentials, host IPC or a general-purpose message bus.
export function providerWorkers() {
  const workers = new Set<() => void>();
  return {
    start({ providerPort, lifetimePort, program, canExtract }: ProviderRequest) {
      let worker: Worker | undefined;
      function close() {
        workers.delete(close);
        worker?.terminate();
        lifetimePort.postMessage('closed');
        lifetimePort.close();
      }
      try {
        if (!/^assets\/provider-[a-f0-9]{64}\.js$/.test(program)) throw Error('Invalid provider');
        worker = new Worker(new URL('./provider-worker.ts', import.meta.url), { type: 'module' });
        workers.add(close);
        lifetimePort.onmessage = close;
        worker.onerror = worker.onmessageerror = close;
        worker.postMessage({ port: providerPort, canExtract, program: new URL(program, document.baseURI).href } satisfies ProviderStart, [providerPort]);
      } catch { providerPort.close(); close(); }
    },
    close() { for (const stop of workers) stop(); },
  };
}
