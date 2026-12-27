import { workerDigest } from './worker-digest';
import { sourceEndpoint } from '@mediamanager/host-core/source-endpoint';
import { providerStorage, restrictProvider } from './provider-environment';
import { providerChannel, type ProviderStart } from './provider-channel';
import { providerFetch } from './provider-fetch';

self.onmessage = ({ data: { port, program, canExtract } }: MessageEvent<ProviderStart>) => {
  self.onmessage = null;
  const stop = self.close.bind(self);
  const channel = providerChannel(port, async (method, args) => (await ready)(method, args), stop);
  const { scopedFetch, takeOriginalBody } = providerFetch(channel.call);
  restrictProvider(scopedFetch);
  const storage = providerStorage(channel.call);
  const ready: Promise<(method: string, args: unknown[]) => Promise<unknown>> =
    import(/* @vite-ignore */ program).then(provider => {
      const source = sourceEndpoint(provider, storage, takeOriginalBody, (bytes: Uint8Array) => bytes, workerDigest,
        canExtract ? (url: string) => channel.call<Record<string, unknown>>('extract', url) : undefined);
      return async (method: string, args: unknown[]) => {
        if (method !== 'effect') return source(method, args);
        const [name, params, info] = args as [string, unknown[], object | undefined];
        const context = info && { ...info, storage, sha256: workerDigest, fetch: globalThis.fetch };
        switch (name) {
          case 'findDanmakuMatches': case 'fetchDanmakuComments':
            return provider[name](params[0], context, ...params.slice(1));
          case 'describeVideoMask': case 'listVideoShaderPasses':
            return provider[name](params[0], context);
          case 'filterDanmakuComments': case 'listPlaybackFilters': case 'detectPlaybackCrop':
            return provider[name](...params);
          default: throw Error('unsupported');
        }
      };
    });
  void ready.catch(() => {});
};
