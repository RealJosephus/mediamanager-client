/** Source adapters supply canonical physical keys separately from the input used for playback. */
export interface AssociatedAudioFile<T> {
  directoryKey: string;
  pathKey: string;
  extension?: string;
  fingerprint?: string;
  input: T;
}

export function companionAudioFiles<T>(directoryKey: string, associated: readonly AssociatedAudioFile<T>[]) {
  const files = associated.filter(file => directoryKey && file.directoryKey === directoryKey && file.pathKey);
  const fingerprintByPath = new Map<string, string>();
  for (const file of files) {
    if (file.fingerprint && !fingerprintByPath.has(file.pathKey)) fingerprintByPath.set(file.pathKey, file.fingerprint);
  }
  const paths = new Set<string>(), fingerprints = new Set<string>();
  return files.filter(file => {
    const fingerprint = fingerprintByPath.get(file.pathKey);
    const duplicate = paths.has(file.pathKey) || (fingerprint !== undefined && fingerprints.has(fingerprint));
    paths.add(file.pathKey);
    if (fingerprint) fingerprints.add(fingerprint);
    return !duplicate;
  });
}

interface EngineStream {
  id: number;
  index: number;
  mediaType: string;
  styledSubtitle?: boolean;
  bitmapSubtitle?: boolean;
  subtitleSupported?: boolean;
  matroskaPreview?: import('./matroska-preview.ts').MatroskaPreviewIndex;
  metadata: Record<string, unknown>;
  codecparProxy: {
    codecId: number; sampleRate: number; chLayout: { nbChannels: number };
    width?: number; height?: number; sampleAspectRatio?: { num: number; den: number };
  };
}

export interface MediaLoadOptions {
  ext?: string;
  isLive?: boolean;
  nativeHlsUrl?: string;
  ioLoaderOptions?: { retryCount: number };
  http?: { credentials: RequestCredentials; referrerPolicy: ReferrerPolicy };
  formatOptions?: { deferFontAttachments: boolean; collectCuePreviews?: boolean };
}

/** Return control to the owner so it can destroy a decoder still opening its input. */
export function waitForMedia<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); }
  });
}

/** AVPlayer resolves a seek with a packet timestamp or a negative error
 * code. A fulfilled promise alone does not confirm that either clock moved. */
export async function seekMedia(player: { seek(milliseconds: bigint): Promise<unknown> }, milliseconds: bigint, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const result = await waitForMedia(player.seek(milliseconds), signal);
  if ((typeof result === 'bigint' || typeof result === 'number') && result < 0) throw Error('media-decoder');
}

export interface CompanionPlayer<T> {
  getAudioOutputNode?(): AudioNode | undefined;
  load(input: T, options?: MediaLoadOptions): Promise<unknown>;
  getStreams(): readonly EngineStream[];
  getSelectedAudioStreamId(): number;
  play(options: { audio: true; video: false; subtitle: false; audioStreamId: number }): Promise<unknown>;
  selectAudio(id: number): Promise<unknown>;
  destroy(): Promise<unknown>;
}

/** Only the decoded PCM pipeline has an engine-owned gain node wired to the device. */
export function decodedPcmOutput<T>(player: CompanionPlayer<T>) {
  const node = player.getAudioOutputNode?.();
  const stream = node && player.getStreams().find(s => s.id === player.getSelectedAudioStreamId());
  const channels = stream?.codecparProxy.chLayout.nbChannels;
  if (!node || node.context.state === 'closed' || !channels || !Number.isInteger(channels) || channels < 1) return;
  return { node, channels };
}

/** Keep track changes on a loaded player ordered, including when it is closed during a switch. */
export function playerAudioTracks<T>(player: CompanionPlayer<T>, startAudio?: (id: number) => Promise<unknown>) {
  const tracks = player.getStreams().filter(stream => stream.mediaType === 'Audio').map(stream => ({
    id: stream.id,
    index: stream.index,
    title: typeof stream.metadata.title === 'string' ? stream.metadata.title : undefined,
    language: typeof stream.metadata.language === 'string' ? stream.metadata.language : undefined,
    codecId: stream.codecparProxy.codecId,
    sampleRate: stream.codecparProxy.sampleRate,
    channels: stream.codecparProxy.chLayout.nbChannels,
  }));
  let pending = Promise.resolve();
  let teardown: Promise<void> | undefined;
  return {
    tracks,
    selected: () => player.getSelectedAudioStreamId(),
    select(id: number) {
      if (!tracks.some(track => track.id === id)) return Promise.reject(new RangeError('Unknown audio track'));
      const change = pending.then(async () => {
        if (teardown) throw new Error('The audio player is closed');
        const current = player.getSelectedAudioStreamId();
        if (current === -1 && startAudio) await startAudio(id);
        else if (current !== id) await player.selectAudio(id);
        if (player.getSelectedAudioStreamId() !== id) throw new Error('The player did not select the requested audio track');
      });
      pending = change.catch(() => {});
      return change;
    },
    destroy() {
      return teardown ??= pending.then(async () => { await player.destroy(); });
    },
  };
}

/** Owns one audio-only player for the lifetime of an associated file, including track changes. */
export async function openCompanionAudio<T>(file: AssociatedAudioFile<T>, player: CompanionPlayer<T>, options?: MediaLoadOptions, signal?: AbortSignal) {
  try {
    await waitForMedia(player.load(file.input, { ...options, formatOptions: { deferFontAttachments: true } }), signal);
    const audio = playerAudioTracks(player, id => player.play({ audio: true, video: false, subtitle: false, audioStreamId: id }));
    if (!audio.tracks.length) throw new RangeError('The companion file contains no audio tracks');
    return audio;
  } catch (error) {
    await player.destroy();
    throw error;
  }
}
