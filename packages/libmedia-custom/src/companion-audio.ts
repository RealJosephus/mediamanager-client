/** Source adapters supply canonical physical keys separately from the input used for playback. */
export interface AssociatedAudioFile<T> {
  directoryKey: string;
  pathKey: string;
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
  matroskaPreview?: import('./matroska-preview.ts').MatroskaPreviewIndex;
  metadata: Record<string, unknown>;
  codecparProxy: {
    codecId: number; sampleRate: number; chLayout: { nbChannels: number };
    width?: number; height?: number; sampleAspectRatio?: { num: number; den: number };
  };
}

/** The current MediaManager stream grants the origin, API prefix, edition and credentials. */
export function libraryAudioUrl(movie: string, index: number, format: string): string {
  const url = new URL(movie);
  const guid = /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;
  const item = /\/Videos\/([^/]+)\/stream$/.exec(url.pathname)?.[1];
  const source = url.searchParams.get('MediaSourceId'), token = url.searchParams.get('ApiKey');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
    !item || !guid.test(item) || !source || !guid.test(source) || !token || url.searchParams.get('Static') !== 'true' ||
    !Number.isSafeInteger(index) || index < 0 || !['mka', 'flac', 'dts'].includes(format)) {
    throw new Error('Invalid library audio selection');
  }
  url.pathname = url.pathname.slice(0, -'stream'.length) + source + '/Audios/' + index + '/Stream.' + format;
  url.search = new URLSearchParams({ ApiKey: token }).toString();
  return url.href;
}

export interface MediaLoadOptions {
  ext?: string;
  isLive?: boolean;
  nativeHlsUrl?: string;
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
