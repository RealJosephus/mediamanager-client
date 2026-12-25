import type { LibraryMovie } from '@mediamanager/app-state/library';
import type { DanmakuFingerprint } from '@mediamanager/plugin-sdk';
import { fromBase64 } from '@exodus/bytes/base64.js';
import { File, FileMode } from 'expo-file-system';
import { readAsStringAsync } from 'expo-file-system/legacy';
import { fetch as streamFetch } from 'expo/fetch';
import { companionOwner, companionStem } from '../../packages/plugin-sdk/src/companion-names';
import { mediaName } from './media-files';
import type { openLibrary } from './library';

export interface CommentMedia {
  scope: string; fingerprint: DanmakuFingerprint; localUri?: string;
  serverFiles?: LibraryMovie['danmakuSidecars'];
  readSidecar?(signal: AbortSignal, reference?: string): Promise<string>;
}
export function libraryCommentMedia(hub: Awaited<ReturnType<typeof openLibrary>>, movie: LibraryMovie): CommentMedia | undefined {
  const scope = movie.slotId;
  if (!scope) return;
  return { scope, fingerprint: { title: movie.seriesName || movie.title, seasonNumber: movie.seasonNumber,
    episodeNumber: movie.episodeNumber, durationSeconds: movie.duration },
    serverFiles: movie.danmakuSidecars,
    readSidecar: movie.canReadDanmakuSidecar ? (signal, reference) => hub.readDanmakuSidecar(scope, reference ?? movie.id,
      AbortSignal.any([signal, AbortSignal.timeout(20000)])) : undefined };
}
export function commentFiles(uri: string) {
  const video = new File(uri);
  const files = video.parentDirectory.list().filter((entry): entry is File => entry instanceof File);
  const videos = new Set(files.flatMap(file => {
    const name = mediaName(file.uri, 'video');
    return name ? [companionStem(name)] : [];
  }));
  const owner = companionStem(video.name);
  return files.filter(file => /\.xml$/i.test(file.name)
    && companionOwner(companionStem(file.name), videos) === owner);
}
const xmlLimit = 16 * 1024 * 1024;
async function decodeXml(read: () => Promise<Uint8Array | undefined>, signal: AbortSignal) {
  const decoder = new TextDecoder(), parts = [];
  let size = 0;
  while (!signal.aborted) {
    const bytes = await read();
    if (!bytes) return parts.join('') + decoder.decode();
    size += bytes.byteLength;
    if (size > xmlLimit) throw new Error('size');
    parts.push(decoder.decode(bytes, { stream: true }));
  }
  throw new Error('aborted');
}
export async function readXml(input: File | string, signal: AbortSignal) {
  if (signal.aborted) throw new Error('aborted');
  if (typeof input !== 'string') {
    const size = input.size;
    if (size > xmlLimit) throw new Error('size');
    if (input.uri.startsWith('content://')) {
      // SAF providers can expose a pipe without supporting seek or file size.
      const read = (length: number) => readAsStringAsync(input.uri, { position: 0, length, encoding: 'base64' });
      let bytes = fromBase64(await read(size > 0 ? size + 1 : xmlLimit + 1));
      if (!signal.aborted && size > 0 && size < xmlLimit && bytes.length > size) bytes = fromBase64(await read(xmlLimit + 1));
      if (signal.aborted) throw new Error('aborted');
      if (bytes.length > xmlLimit) throw new Error('size');
      return new TextDecoder().decode(bytes);
    }
    const handle = input.open(FileMode.ReadOnly);
    try {
      return await decodeXml(async () => {
        const bytes = await handle.readBytes(64 * 1024);
        return bytes.length ? bytes : undefined;
      }, signal);
    } finally { handle.close(); }
  }
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('address');
  const response = await streamFetch(url.href, { credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > xmlLimit) {
    await response.body?.cancel();
    throw new Error(response.ok ? 'size' : 'response');
  }
  const reader = response.body.getReader();
  try {
    return await decodeXml(async () => {
      const { value, done } = await reader.read();
      return done ? undefined : value;
    }, signal);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
