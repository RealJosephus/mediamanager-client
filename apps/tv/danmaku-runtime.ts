import { commentServices } from './danmaku-services';
import { checkHostCapabilities, validatePluginManifest, type DanmakuFingerprint } from '@mediamanager/plugin-sdk';
import { danmaku } from '@mediamanager/tv-library-bundle';
import { requireNativeModule } from 'expo';
import { fetch as streamFetch } from 'expo/fetch';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { commentPort, type CommentVM } from './danmaku-port';
import { openLibraryStore } from './library';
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
  const storage = (await openLibraryStore()).scopedPluginStorage(provider.manifest.id, scope);
  const { service, dispose } = commentServices(storage, streamFetch as typeof fetch, bytes => digest(CryptoDigestAlgorithm.SHA256, bytes));
  const port = commentPort(await native().Runtime.open(provider.bytecode()), service, dispose);
  try {
    await port.call('initialize', { appVersion: version, locale, deviceId: 'host-runtime' });
    return { ...port, storage };
  } catch (error) { port.close(); throw error; }
}
export type CommentSession = Awaited<ReturnType<typeof openComments>>;
