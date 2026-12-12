import type { SourcePluginFieldValues, WebDataRemoval, WorkspaceSession } from '@mediamanager/plugin-sdk';
import { providerChannel } from './provider-channel';
import { providerStorage, restrictProvider } from './provider-environment';

export interface WorkspaceStart {
  port: MessagePort;
  program: string;
  metadata: { deviceId: string; locale: string; appVersion: string };
  engine?: { backend: string; namedProfiles: boolean; privateProfiles: boolean; dataRemoval?: WebDataRemoval; methods: string[] };
  values: SourcePluginFieldValues;
}

self.onmessage = ({ data: { port, program, metadata, engine, values } }: MessageEvent<WorkspaceStart>) => {
  self.onmessage = null;
  const stop = self.close.bind(self);
  const lifetime = new AbortController();
  const channel = providerChannel(port, async (method, args) => {
    const session = await ready;
    switch (method) {
      case 'snapshot': return session.getSnapshot();
      case 'execute': return session.executeAction(args[0] as string, args[1] as Record<string, unknown> | undefined);
      case 'dispose': lifetime.abort(); return session.dispose();
      default: throw Error('Unsupported request');
    }
  }, stop);
  const webEngine = engine && Object.freeze({
    backend: engine.backend, namedProfiles: engine.namedProfiles, privateProfiles: engine.privateProfiles,
    dataRemoval: engine.dataRemoval,
    ...Object.fromEntries(engine.methods.map(name => [name, (...args: unknown[]) => channel.call('engine', name, ...args)])),
  });
  const context = Object.freeze({ ...metadata, storage: providerStorage(channel.call), webEngine, signal: lifetime.signal });
  restrictProvider();
  const ready: Promise<WorkspaceSession> = import(/* @vite-ignore */ program).then(module => module.openWorkspace(values, context));
  // The host may have withdrawn the grant before issuing its first request.
  void ready.catch(() => {});
};
