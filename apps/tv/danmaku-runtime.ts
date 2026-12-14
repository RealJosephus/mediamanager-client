import { providerAccess, type SourceAccess } from '@mediamanager/host-core/source-runtime';
import type { SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { commentServices } from './danmaku-services';
import { checkHostCapabilities, validatePluginManifest, type DanmakuFingerprint } from '@mediamanager/plugin-sdk';
import { danmaku } from '@mediamanager/tv-library-bundle';
import { requireNativeModule } from 'expo';
import { fetch as streamFetch } from 'expo/fetch';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { commentPort, type CommentVM } from './danmaku-port';
import { effectStorage } from './library';
import { playbackPlugins } from './playback-plugins';
import { version } from './package.json';

interface NativeComments {
  Runtime: { open(program: string): Promise<CommentVM> };
  localFingerprint(uri: string): Promise<Pick<DanmakuFingerprint, 'prefixMd5' | 'fileSizeBytes'>>;
}
const native = () => requireNativeModule<NativeComments>('TVDanmaku');
export const localFingerprint = (uri: string) => native().localFingerprint(uri);
const seen = new Set<string>();
export const providers = danmaku.flatMap(entry => {
  const checked = validatePluginManifest(entry.manifest);
  if (!checked.valid || checked.manifest.slot !== 'danmaku' || seen.has(checked.manifest.id)
    || !checkHostCapabilities(checked.manifest, new Set(['rawHttpHeaders'])).eligible) return [];
  seen.add(checked.manifest.id);
  return [{ manifest: checked.manifest, bytecode: entry.bytecode }];
});
export type CommentProvider = typeof providers[number];
export async function openComments(provider: CommentProvider, scope: string, locale: string) {
  const slot = provider.manifest.slot;
  if (slot !== 'video-mask' && slot !== 'danmaku') throw Error('unsupported');
  await playbackPlugins.activate(slot, provider.manifest.id);
  const storage = effectStorage(provider.manifest.id, scope);
  let access: SourceAccess | undefined;
  const { service, dispose } = commentServices(storage, streamFetch as typeof fetch, bytes => digest(CryptoDigestAlgorithm.SHA256, bytes),
    (url, headers, delivery) => access?.authorize(url, headers, delivery) === true, true);
  const port = commentPort(await native().Runtime.open(provider.bytecode()), service, dispose);
  try {
    await port.call('initialize', { appVersion: version, locale, deviceId: 'host-runtime' });
    return { ...port, storage, async call<T>(method: string, ...args: unknown[]): Promise<T> {
      if (method !== 'find' && method !== 'load') return port.call<T>(method, ...args);
      if (access) throw Error('busy');
      access = providerAccess(provider.manifest, args[1] as SourcePluginFieldValues);
      try { return await port.call<T>(method, ...args); }
      finally { access = undefined; }
    } };
  } catch (error) { port.close(); throw error; }
}
export type CommentSession = Awaited<ReturnType<typeof openComments>>;
