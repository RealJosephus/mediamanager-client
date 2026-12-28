import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { supportsNativePlaybackType } from '@mediamanager/libmedia-custom/native-playback';

export interface OfflinePlayerRequest { offlinePlayerPort: MessagePort; decoder?: { nativeType?: string } }

/** Called in the window. Some browsers expose ServiceWorkerContainer only there. */
export async function forwardOfflinePlayerRequest({ offlinePlayerPort: reply, decoder }: OfflinePlayerRequest) {
  try {
    if (!navigator.serviceWorker) throw new Error('request');
    if (decoder?.nativeType && supportsNativePlaybackType(document.createElement('video'), decoder.nativeType)) {
      reply.postMessage(true); reply.close(); return;
    }
    const registration = await navigator.serviceWorker.getRegistration() ?? await navigator.serviceWorker.register('./sw.js');
    const worker = registration.active ?? (await navigator.serviceWorker.ready).active;
    if (!worker) throw new Error('request');
    worker.postMessage(decoder ? 'pin-download-decoder' : 'pin-download-player', [reply]);
  } catch { reply.postMessage(false); reply.close(); }
}

/** Request only this build's shipped resources. No account or media URLs cross the port. */
export async function pinOfflinePlayer(signal: AbortSignal, decoder?: OfflinePlayerRequest['decoder']) {
  if (!import.meta.env.PROD) return;
  const channel = new MessageChannel();
  await new Promise<void>((resolve, reject) => {
    const close = () => {
      clearTimeout(handshake);
      signal.removeEventListener('abort', abort);
      channel.port1.close();
    };
    const abort = () => { channel.port1.postMessage('cancel'); close(); reject(signal.reason); };
    const handshake = setTimeout(() => { close(); reject(new Error('request')); }, 20000);
    signal.addEventListener('abort', abort, { once: true });
    channel.port1.onmessage = ({ data }) => {
      if (data === 'pinning') { clearTimeout(handshake); return; }
      close();
      if (data === true) resolve(); else reject(new Error(data === 'space' ? 'space' : decoder ? 'decoder' : 'request'));
    };
    if (signal.aborted) abort();
    else self.postMessage({ offlinePlayerPort: channel.port2, decoder } satisfies OfflinePlayerRequest, { transfer: [channel.port2] });
  });
}

export async function prepareOfflinePlayback(file: File, signal: AbortSignal) {
  if (!import.meta.env.PROD) return;
  const probe = await inspectLocalMedia(file).catch(() => undefined);
  signal.throwIfAborted();
  await pinOfflinePlayer(signal, { nativeType: probe && !probe.subtitleDecoder && probe.audioTrackCount <= 1 ? probe.contentType : undefined });
}
