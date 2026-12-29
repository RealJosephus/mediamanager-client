import { providerAccess, type SourceAccess } from '@mediamanager/host-core/source-runtime';
import type { DanmakuFingerprint, ScopedStorage, SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { commentServices } from './danmaku-services';
import { requireNativeModule } from 'expo';
import { tvPluginHost } from './plugin-native';
import { openPluginPort } from './plugin-program';
import { effectStorage } from './library';
import { playbackPlugins, playbackPrograms } from './playback-plugins';
import { version } from './package.json';

interface NativeComments {
  localFingerprint(uri: string): Promise<Pick<DanmakuFingerprint, 'prefixMd5' | 'fileSizeBytes'>>;
}
const native = () => requireNativeModule<NativeComments>('TVDanmaku');
export const localFingerprint = (uri: string) => native().localFingerprint(uri);
export const providers = playbackPrograms.danmaku;
export type CommentProvider = typeof providers[number];
export async function openComments(provider: CommentProvider, scope: string, locale: string) {
  const slot = provider.manifest.slot;
  if (slot !== 'video-mask' && slot !== 'danmaku') throw Error('unsupported');
  const grant = await playbackPlugins.activate(slot, provider.manifest.id);
  const scoped = effectStorage(provider.manifest.id, scope);
  const storage: ScopedStorage = {
    async get(key) { grant.throwIfAborted(); return scoped.get(key); },
    async set(key, value) { grant.throwIfAborted(); return scoped.set(key, value); },
    async delete(key) { grant.throwIfAborted(); return scoped.delete(key); },
    async listKeys() { grant.throwIfAborted(); return scoped.listKeys(); },
  };
  let access: SourceAccess | undefined;
  const { service, dispose } = commentServices(storage, tvPluginHost.fetch, tvPluginHost.sha256,
    (url, headers, delivery) => access?.authorize(url, headers, delivery) === true, true);
  const port = openPluginPort(tvPluginHost, provider, service, dispose, grant);
  try {
    const info = await port.call<{ canFindMatches: boolean } | undefined>('initialize', { appVersion: version, locale, deviceId: 'host-runtime' });
    return { ...port, storage, canFindMatches: info?.canFindMatches === true, async call<T>(method: string, ...args: unknown[]): Promise<T> {
      if (method !== 'find' && method !== 'load') return port.call<T>(method, ...args);
      if (access) throw Error('busy');
      access = providerAccess(provider.manifest, args[1] as SourcePluginFieldValues);
      try { return await port.call<T>(method, ...args); }
      finally { access = undefined; }
    } };
  } catch (error) { port.close(); throw error; }
}
export type CommentSession = Awaited<ReturnType<typeof openComments>>;
