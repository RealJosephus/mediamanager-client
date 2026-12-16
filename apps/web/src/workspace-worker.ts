import type { SourceFetch, SourcePluginConnectContext, SourcePluginFieldValues, WebDataRemoval, WorkspaceSession } from '@mediamanager/plugin-sdk';
import { providerChannel } from './provider-channel';
import { providerStorage, restrictProvider } from './provider-environment';

export interface WorkspaceStart {
  port: MessagePort;
  program: string;
  canFetch: boolean;
  metadata: Pick<SourcePluginConnectContext, 'deviceId' | 'locale' | 'appVersion' | 'formatLocale' | 'hourCycle'>;
  engine?: { backend: string; defaultContentMode?: 'mobile' | 'desktop'; userAgents?: Readonly<Record<'mobile' | 'desktop', string>>;
    namedProfiles: boolean; privateProfiles: boolean; privateWindow?: boolean; downloadTargets?: 'same-origin' | 'http'; dataRemoval?: WebDataRemoval; methods: string[] };
  values: SourcePluginFieldValues;
}

self.onmessage = ({ data: { port, program, metadata, engine, values, canFetch } }: MessageEvent<WorkspaceStart>) => {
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
    backend: engine.backend, defaultContentMode: engine.defaultContentMode, namedProfiles: engine.namedProfiles, privateProfiles: engine.privateProfiles,
    privateWindow: engine.privateWindow, userAgents: engine.userAgents, dataRemoval: engine.dataRemoval, downloadTargets: engine.downloadTargets,
    ...Object.fromEntries(engine.methods.map(name => [name, (...args: unknown[]) => channel.call('engine', name, ...args)])),
  });
  const fetchText: SourceFetch | undefined = canFetch ? async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'GET' || request.body) throw Error('Text resources require GET');
    request.signal.throwIfAborted();
    const reply = await channel.call<{ status: number; text: string }>('getResource', request.url);
    request.signal.throwIfAborted();
    return new Response(reply.text, { status: reply.status });
  } : undefined;
  const context = Object.freeze({ ...metadata, storage: providerStorage(channel.call), webEngine, fetch: fetchText, signal: lifetime.signal });
  restrictProvider(fetchText);
  const ready: Promise<WorkspaceSession> = import(/* @vite-ignore */ program).then(module => module.openWorkspace(values, context));
  // The host may have withdrawn the grant before issuing its first request.
  void ready.catch(() => {});
};
