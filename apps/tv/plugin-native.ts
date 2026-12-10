import { requireNativeModule } from 'expo';
import { fetch as streamFetch } from 'expo/fetch';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import type { CommentVM } from './danmaku-port';
import type { TVPluginHost } from './plugin-program';

export const tvPluginHost: TVPluginHost = {
  open: image => requireNativeModule<{ Runtime: { open(program: string): Promise<CommentVM> } }>('TVDanmaku').Runtime.open(image),
  fetch: (url, init) => streamFetch(url, init) as Promise<Response>,
  sha256: bytes => digest(CryptoDigestAlgorithm.SHA256, bytes),
};
