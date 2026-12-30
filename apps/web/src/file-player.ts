import type { LevelController } from '@mediamanager/app-state/playback-levels';
import type { TransportState } from '@mediamanager/app-state/player-controls';
import { mediaFailureCode, serverStreamFallback } from '@mediamanager/app-state/video';
import { audioFileAt, audioFileIndex, decoderAudioRows } from '@mediamanager/host-core/decoder-tracks';
import { confirmHls } from './direct-stream';
import { browserDecoderAvailable } from './playback-probe';
import { adoptPreparedAudioContext, appleTouchBrowser, browserLevels } from './browser-levels';
import { mediaLanguageName, mediaTrackLabel, message as t } from '@mediamanager/i18n';
import { createRenditions, separateVideoRenditions, type Renditions, type VideoVariant } from '@mediamanager/app-state/renditions';
import { attachVideoTextTracks, FirstFrameTimeout, openWebPlayback, waitForFirstFrame, type NativePlaybackSource } from '@mediamanager/libmedia-custom/native-playback';
import type { LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import { subRipToWebVtt } from '@mediamanager/libmedia-custom/subrip';
import { utf8WebVtt } from '@mediamanager/libmedia-custom/subtitle-text';
import { createPlaybackPresentation, type PresentationTransport } from '@mediamanager/libmedia-custom/playback-presentation';
import { engineChapters, type PlaybackChapter } from '@mediamanager/libmedia-custom/chapters';
import type { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { decodedPcmOutput, playerAudioTracks, seekMedia, waitForMedia, type AssociatedAudioFile, type MediaLoadOptions } from '@mediamanager/libmedia-custom/companion-audio';
import { openHybridPlayback } from '@mediamanager/libmedia-custom/hybrid-playback';
import { openMatroskaWindows } from '@mediamanager/libmedia-custom/cluster-window';
import { broadcastRecording, type FileInputConstructor, type SeekableMediaInput } from '@mediamanager/libmedia-custom/seekable-input';
import { MediaHttpError } from '@mediamanager/host-core/media-range';
import { openDirectMatroska, type DirectRangeFallback, type FetchInputConstructor } from '@mediamanager/libmedia-custom/direct-matroska';
import type { MatroskaPreviewSource } from '@mediamanager/libmedia-custom/matroska-preview';
import type { PlaybackStatistics } from './playback-statistics';
import { bufferedAhead, engineNavigation } from './engine-navigation';
import { browserPlaybackFilters } from './playback-filter-target';
import { browserMaskSource } from './video-mask-source';
import { createCueDelay, createTimedCueReader } from './video-cues';
import { shaderLifetime, webShaderTarget, type ShaderTarget } from './video-shader-target';
import type { MaskFrameSource } from './video-mask-plan';
import { prepareSubtitleFiles, readRemoteSubtitleFonts, readSubtitleFonts, withSubtitleOverlays, type RemoteCaption } from './subtitle-overlays';
import type { AssDialogueUpdate } from '@mediamanager/libmedia-custom/ass-overlay';
import { readFallbackSubtitleFonts, type SubtitleFontList } from '@mediamanager/libmedia-custom/subtitle-fonts';
import type { SourceAudioTrack, SourceExternalAudioFile, SourceMatroskaWindows, SourceMediaRangeHeaders, SourceSpatialVideo, SourceStreamStripStats } from '@mediamanager/plugin-sdk';

import type { SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';

type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;

type EngineInput = File | string | SeekableMediaInput;
type HybridFactory = Parameters<typeof openHybridPlayback<EngineInput>>[0]['createPlayer'];
interface EngineSubtitleTrack {
  id: number;
  index: number;
  title?: string;
  language?: string;
  styledSubtitle?: boolean;
  bitmapSubtitle?: boolean;
  documentSubtitle?: 'ttml' | 'tx3g';
  subtitleSupported?: boolean;
  teletextPage?: number;
  captionService?: string;
  hearingImpaired?: boolean;
}
interface EnginePlayer extends ReturnType<HybridFactory> {
  load(input: EngineInput, options?: MediaLoadOptions & { externalSubtitles?: { source: File; title: string; lang: string }[] }): Promise<void>;
  play(options?: { audio: boolean; video: boolean; subtitle: boolean; audioStreamId?: number; preferMSE?: boolean }): Promise<void>;
  pause(): Promise<void>;
  seek(time: bigint): Promise<bigint>;
  destroy(): Promise<void>;
  getDuration(): bigint;
  isLive(): boolean;
  getPlaybackRate(): number;
  setPlaybackRate(rate: number): void;
  getVolume(): number;
  setVolume(value: number, immediate?: boolean): void;
  getSelectedVideoStreamId(): number;
  resize(width: number, height: number): void;
  bufferedCue: MatroskaPreviewSource['bufferedCue'];
  getStats(): { width: number; height: number; videocodec: string; audiocodec: string; videoFrameRenderCount: bigint; videoFrameDropCount: number;
    bandwidth: number; videoPacketQueueLength: number; videoEncodeFramerate: number };
  getVideoList(): Promise<{ list: VideoVariant[]; selectedIndex: number }>;
  selectVideo(index: number, smooth: boolean, waitForPresentation: boolean): Promise<void>;
  getHybridAudioStreamId(preferIndependent?: boolean): number;
  readonly currentTime: bigint;
  on(event: string, handler: () => void): void;
  off?(event: string, handler: () => void): void;
  getSubtitleStreams?(): EngineSubtitleTrack[];
  getSelectedSubtitleStreamId(slot?: 0 | 1): number;
  isSubtitleEnabled?(slot?: 0 | 1): boolean;
  selectSubtitle(id: number, slot?: 0 | 1, signal?: AbortSignal): Promise<unknown>;
  swapSubtitles?(): Promise<void>;
  setSubtitleEnable(enabled: boolean, slot?: 0 | 1): Promise<void>;
  setSubtitleDelay(milliseconds: number, slot?: 0 | 1): void;
  getSubtitleDelay(slot?: 0 | 1): number;
  readAssDialogues(generation: number, count: number, slot?: 0 | 1): AssDialogueUpdate | null;
  readBitmapSubtitles(generation: number, slot?: 0 | 1): ReturnType<NonNullable<CaptionSlot['readBitmaps']>>;
  getDocumentSubtitleFormat?(slot?: 0 | 1): 'ttml' | 'tx3g' | undefined;
  readDocumentSubtitles?(generation: number, slot?: 0 | 1): ReturnType<NonNullable<CaptionSlot['readDocuments']>>;
  delegateAss(enabled: boolean, slot?: 0 | 1): void;
  delegateText?(enabled: boolean, slot?: 0 | 1): void;
  readTextSubtitles?(slot: 0 | 1, time: number, lookahead: number, history?: number): readonly TimedCaption[];
}
interface EngineConstructor {
  audioContext?: AudioContext;
  new(options: { container: HTMLElement; wasmBaseUrl: string; enableHardware?: boolean; enableWebCodecs?: boolean;
    delegateBitmapSubtitles?: boolean; delegateDvbSubtitles?: boolean; delegateAribSubtitles?: boolean;
    delegateTeletextSubtitles?: boolean; delegateClosedCaptions?: boolean;
    delegateXsubSubtitles?: boolean; delegateDocumentSubtitles?: boolean } & Partial<Omit<Parameters<HybridFactory>[0], 'container'>>): EnginePlayer;
  Events: { ENDED: string; ERROR: string; PLAYED: string; PAUSED: string; SEEKED: string; SUBTITLE_STREAMS_CHANGE?: string };
  IOLoader?: { CustomIOLoader?: new () => object; FetchIOLoader?: FetchInputConstructor; FileIOLoader?: FileInputConstructor };
}
declare global { interface Window { AVPlayer?: EngineConstructor } }

declare const __MM_ENGINE_PATH__: string;
const engineBase = new URL(__MM_ENGINE_PATH__, document.baseURI);
let loading: Promise<EngineConstructor> | undefined;
export function loadPlaybackDecoder() {
  if (window.AVPlayer) return Promise.resolve(window.AVPlayer);
  return loading ??= new Promise<EngineConstructor>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL('avplayer/avplayer.js', engineBase).href;
    const failed = () => {
      loading = undefined;
      script.remove();
      reject(Error(t('player:decoderUnavailable'), { cause: 'media-decoder-load' }));
    };
    script.onload = () => window.AVPlayer ? resolve(window.AVPlayer) : failed();
    script.onerror = failed;
    document.head.append(script);
  });
}

interface AudioTrack { id: number; index?: number; title?: string; language?: string }
export function audioTrackLabel(track: AudioTrack, ordinal: number) {
  return mediaTrackLabel(track, ordinal + 1);
}

export interface TimedCaption {
  start: number;
  end: number;
  text: string;
  webvtt: boolean;
  cue?: VTTCue;
  settings?: string;
  identifier?: string;
}

export interface CaptionSlot {
  selected(): number;
  select(id: number, signal?: AbortSignal): Promise<void>;
  delay(milliseconds: number): void | Promise<void>;
  ass?: { read(generation: number, count: number): AssDialogueUpdate | null; delegate(enabled: boolean): void };
  readBitmaps?: import('@mediamanager/libmedia-custom/bitmap-overlay').ReadBitmaps;
  documentFormat?(): 'ttml' | 'tx3g' | undefined;
  readDocuments?: import('@mediamanager/libmedia-custom/document-subtitles').ReadDocuments;
  text?: {
    delegate(enabled: boolean): void;
    read(time: number, lookahead: number): readonly TimedCaption[];
  };
}

export interface FilePlayback {
  levels?: LevelController;
  renditions?: Renditions;
  replaceVideo?(input: string, extension: string,
    commit: (binding: Pick<FilePlayback, 'video' | 'shaderTarget' | 'maskSource'>) => void): Promise<void>;
  filterTarget?: import('@mediamanager/host-core/playback-filters').FilterTarget;
  shaderTarget?: ShaderTarget;
  video?: HTMLVideoElement;
  maskSource?: MaskFrameSource;
  cuePreview?: MatroskaPreviewSource;
  subtitleFrame?(): { time: number; width: number; height: number };
  chapters?: readonly PlaybackChapter[];
  statistics(): PlaybackStatistics;
  hasUnlistedAudioTracks?(): boolean;
  switchAudioRequiresNewSession?: boolean;
  changeAudioFile?(index: number): boolean;
  originalTracks?: readonly AudioTrack[];
  loadSubtitleFonts?(signal: AbortSignal): Promise<Uint8Array[]>;
  captions?: CaptionSlot & {
    tracks: { id: number; index?: number; external?: boolean; label: string; language?: string; styled?: boolean; bitmap?: boolean;
      document?: 'ttml' | 'tx3g'; title?: string; forced?: boolean; captionService?: string; hearingImpaired?: boolean;
      sami?: { index: number; channel: string | number } }[];
    secondary?: CaptionSlot;
    swap?(): Promise<void>;
    delayMs?(slot: 0 | 1): number;
    layout?(): SubtitleLayout;
    setLayout?(value: SubtitleLayout): Promise<void>;
    collision?(): boolean;
    rebind?(): Promise<void>;
    observeDisabled?(callback: (slot: 0 | 1) => void): void;
    observeTracks?(callback: () => void): () => void;
  };
  systemFullscreen?(): Promise<boolean>;
  pictureInPicture?(): Promise<boolean>;
  canPictureInPicture?(): boolean;
  audio?: {
    tracks: readonly AudioTrack[];
    selected(): number;
    select(id: number): Promise<void>;
    delay?(milliseconds: number): void | Promise<void>;
  };
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number): Promise<void>;
  /** The transport may already display the target while the decoder is still seeking. */
  seeking?(): boolean;
  setImmersive(value: boolean): void;
  state(): TransportState;
  destroy(): Promise<void>;
}

function softwareSubtitleFrame(player: EnginePlayer) {
  const id = player.getSelectedVideoStreamId();
  const params = player.getStreams().find(stream => stream.id === id)?.codecparProxy;
  const sar = params?.sampleAspectRatio;
  const pixelAspect = sar && sar.num > 0 && sar.den > 0 ? sar.num / sar.den : 1;
  const displayAspect = params?.width && params.height ? params.width * pixelAspect / params.height : 0;
  return () => {
    const { width, height } = player.getStats();
    // WebCodecs may already report display dimensions. WASM reports decoded pixels.
    const presented = Math.abs(width - height * displayAspect) <= 1;
    return { time: Number(player.currentTime) / 1000, height,
      width: presented ? width : Math.floor(width * pixelAspect) };
  };
}

function surfaceStatistics(video: HTMLVideoElement, pipeline: string): PlaybackStatistics {
  const quality = video.getVideoPlaybackQuality?.();
  return { pipeline, width: video.videoWidth, height: video.videoHeight,
    frames: quality && quality.totalVideoFrames - quality.droppedVideoFrames, dropped: quality?.droppedVideoFrames };
}

function selectedAudioLabel(audio: FilePlayback['audio']) {
  if (!audio) return;
  const id = audio.selected();
  const ordinal = audio.tracks.findIndex(item => item.id === id);
  return ordinal < 0 ? undefined : audioTrackLabel(audio.tracks[ordinal]!, ordinal);
}

function videoCaptions(video: HTMLVideoElement, signal: AbortSignal): FilePlayback['captions'] {
  const list = Array.from(video.textTracks).filter(t => t.kind === 'captions' || t.kind === 'subtitles');
  if (!list.length) return;
  const shift = createCueDelay();
  let disabled: ((slot: 0 | 1) => void) | undefined;
  const states = [list.findIndex(track => track.mode === 'showing'), -1].map(id =>
    ({ id, ms: 0, hidden: false, read: createTimedCueReader() }));
  function apply() {
    list.forEach((track, id) => {
      const current = states.find(state => state.id === id);
      track.mode = current ? current.hidden ? 'hidden' : 'showing' : 'disabled';
      if (current) shift(track, current.ms / 1000);
    });
  }
  for (const element of video.querySelectorAll('track')) element.addEventListener('load', apply, { signal });
  video.textTracks.addEventListener('change', () => {
    for (const index of [0, 1] as const) {
      const current = states[index]!;
      if (current.id !== -1 && list[current.id]?.mode === 'disabled') {
        current.id = -1;
        disabled?.(index);
      }
    }
  }, { signal });
  const slot = (index: number): CaptionSlot => ({
    selected: () => states[index]!.id,
    async select(id) {
      if (id !== -1 && !list[id]) throw Error(t('player:subtitleUnavailable'));
      states[index]!.id = id;
      apply();
    },
    delay(milliseconds) {
      if (!Number.isFinite(milliseconds)) throw new RangeError(t('player:invalidSubtitleDelay'));
      const state = states[index]!, saved = state.ms;
      state.ms = milliseconds;
      try { apply(); } catch (reason) { state.ms = saved; apply(); throw reason; }
    },
    text: {
      delegate(hidden) { if (states[index]!.hidden !== hidden) { states[index]!.hidden = hidden; apply(); } },
      read(time, lookahead) {
        const { read, id, ms } = states[index]!;
        return read(list[id], time, lookahead, ms);
      },
    },
  });
  return { tracks: list.map((track, id) => ({ id, language: track.language, get label() {
    return track.label || mediaLanguageName(track.language) || t('player:numberedTrack', { number: id + 1 });
  } })), ...slot(0), secondary: slot(1), async swap() { states.reverse(); apply(); },
    observeDisabled(callback) { disabled = callback; } };
}

function engineCaptions(player: EnginePlayer, host: HTMLElement, changes?: string): FilePlayback['captions'] {
  let subtitles: EngineSubtitleTrack[] = player.getSubtitleStreams?.() ?? player.getStreams().filter(s => s.mediaType === 'Subtitle')
    .map(s => ({ ...s, language: typeof s.metadata.language === 'string' ? s.metadata.language : undefined,
      teletextPage: typeof s.metadata.teletextPage === 'number' ? s.metadata.teletextPage : undefined,
      hearingImpaired: s.metadata.hearingImpaired === true,
      title: s.metadata.title ? String(s.metadata.title) : undefined }));
  if (!subtitles.length && !changes) return;
  const states = ([0, 1] as const).map(slot => ({
    enabled: player.isSubtitleEnabled?.(slot) ?? (slot === 0 && player.getSelectedSubtitleStreamId() !== -1),
    delay: player.getSubtitleDelay(slot) || 0,
    delegated: false,
  }));
  function layout() {
    host.toggleAttribute('data-plain-captions', states.some(({ enabled, delegated }, slot) => enabled && !delegated &&
      subtitles.some(s => s.id === player.getSelectedSubtitleStreamId(slot as 0 | 1) && !s.styledSubtitle && !s.bitmapSubtitle
        && !player.getDocumentSubtitleFormat?.(slot as 0 | 1))));
  }
  const slot = (index: 0 | 1): CaptionSlot => ({
    ass: { read: (generation, count) => player.readAssDialogues(generation, count, index),
      delegate: enabled => player.delegateAss(enabled, index) },
    readBitmaps: generation => player.readBitmapSubtitles(generation, index),
    documentFormat: () => player.getDocumentSubtitleFormat?.(index),
    readDocuments: generation => player.readDocumentSubtitles?.(generation, index) ?? null,
    text: player.readTextSubtitles && player.delegateText ? {
      delegate(value) {
        if (states[index]!.delegated === value) return;
        player.delegateText!(value, index);
        states[index]!.delegated = value;
        layout();
      },
      read: (time, lookahead) => player.readTextSubtitles!(index, time, lookahead, 350),
    } : undefined,
    selected: () => states[index]!.enabled ? player.getSelectedSubtitleStreamId(index) : -1,
    async delay(milliseconds) {
      if (!Number.isFinite(milliseconds)) throw new RangeError(t('player:invalidSubtitleDelay'));
      const next = Math.round(milliseconds), state = states[index]!, saved = player.getSubtitleDelay(index);
      if (saved !== next) {
        player.setSubtitleDelay(next, index);
        try {
          // Changing the delay schedules a demux reposition. Wait for
          // that work before the overlay asks for the new generation.
          if (state.enabled) await player.setSubtitleEnable(true, index);
        } catch (reason) { player.setSubtitleDelay(saved, index); throw reason; }
      }
      state.delay = next;
    },
    async select(id, signal) {
      signal?.throwIfAborted();
      const state = states[index]!;
      if (state.enabled && id !== -1 && player.getSelectedSubtitleStreamId(index) === id) return;
      if (id !== -1 && (!state.enabled || player.getSelectedSubtitleStreamId(index) !== id)) {
        await player.selectSubtitle(id, index, signal);
        state.delegated = false;
        signal?.throwIfAborted();
        if (player.getSelectedSubtitleStreamId(index) !== id) throw Error(t('player:subtitleUnavailable'));
      }
      if (id !== -1 && state.delay !== player.getSubtitleDelay(index)) player.setSubtitleDelay(state.delay, index);
      await player.setSubtitleEnable(id !== -1, index);
      state.enabled = id !== -1;
      layout();
    },
  });
  const options = () => !player.getSubtitleStreams && player.getSelectedSubtitleStreamId() === -1 ? [] :
    subtitles.filter(s => s.subtitleSupported !== false).map(s => ({
      id: s.id, index: s.captionService ? undefined : s.index, styled: s.styledSubtitle, bitmap: s.bitmapSubtitle,
      language: s.language, title: s.title, captionService: s.captionService, document: s.documentSubtitle,
      hearingImpaired: s.hearingImpaired,
      get label() {
        const label = s.title || mediaLanguageName(s.language) || s.captionService || t('player:numberedTrack', { number: s.id + 1 });
        return [label, s.captionService !== label && s.captionService, s.teletextPage,
          s.hearingImpaired && !/\bSDH\b/i.test(label) && 'SDH'].filter(Boolean).join(' · ');
      },
    }));
  const tracks = options();
  layout();
  return {
    tracks,
    observeTracks: changes && player.getSubtitleStreams ? callback => {
      const update = () => {
        subtitles = player.getSubtitleStreams!();
        tracks.splice(0, tracks.length, ...options());
        layout();
        callback();
      };
      player.on(changes, update);
      update();
      return () => player.off?.(changes, update);
    } : undefined,
    ...slot(0), secondary: player.swapSubtitles ? slot(1) : undefined,
    swap: player.swapSubtitles ? async () => { await player.swapSubtitles!(); states.reverse(); layout(); } : undefined,
  };
}

export async function playFile(surface: HTMLDivElement, stage: HTMLElement, file: File, probe: Probe, signal: AbortSignal,
  onError: (message: string) => void, options: {
    companion?: AssociatedAudioFile<File>; captions?: readonly LocalCaption[]; allAudioTracks?: boolean; startTime?: number;
  } = {}): Promise<FilePlayback> {
  const { companion, captions = [], allAudioTracks, startTime } = options;
  const { overlays, plain } = await prepareSubtitleFiles(captions, signal);
  const open = (descriptor: Probe) => openMedia(surface, stage, { input: file, title: file.name, startTime,
    native: descriptor?.subtitleDecoder && browserDecoderAvailable() ? undefined : descriptor, audioTrackCount: descriptor?.audioTrackCount }, signal, onError, companion, plain);
  let session: FilePlayback;
  if (allAudioTracks && probe) {
    try {
      session = await open(undefined);
      if ((session.audio?.tracks.length ?? 0) < probe.audioTrackCount) {
        await session.destroy();
        throw Error(t('player:audioTracksUnavailable'));
      }
    } catch (reason) {
      signal.throwIfAborted();
      onError(reason instanceof Error ? reason.message : String(reason));
      session = await open(probe);
    }
  } else session = await open(probe);
  const playback = await withSubtitleOverlays(session, surface, overlays, signal, onError);
  return withOrderedSeeks(playback, signal, playback.chapters?.length ? playback.chapters : probe?.chapters);
}

function withOrderedSeeks(playback: FilePlayback, signal: AbortSignal, chapters = playback.chapters): FilePlayback {
  let latest = 0, pending = Promise.resolve(), closing = false;
  let seekTarget: number | undefined;
  return { ...playback, chapters, seeking: () => seekTarget !== undefined || !!playback.seeking?.(), state() {
    const snapshot = playback.state();
    return seekTarget === undefined ? snapshot : { ...snapshot, time: seekTarget };
  }, seek(time) {
    const request = ++latest;
    seekTarget = time;
    const finished = pending.then(() => {
      if (request === latest && !closing && !signal.aborted) return playback.seek(time);
    }).finally(() => {
      if (request === latest) seekTarget = undefined;
    });
    pending = finished.catch(() => {});
    return finished;
  }, async destroy() {
    closing = true;
    await pending.catch(() => {});
    await playback.destroy();
  } };
}

export interface NetworkMovie {
  mediaSourceId?: string;
  localRecovery?: import('@mediamanager/app-state/playback-recovery').LocalRecovery;
  mediaReferrer?: string;
  sourcePluginId?: string;
  musicGainDb?: number;
  separateVideo?: import('@mediamanager/plugin-sdk').SourcePreparedStream['separateVideo'];
  qualities?: readonly import('@mediamanager/plugin-sdk').QualityOption[];
  selectedQualityId?: string;
  headsetMovie?: { sessionId: string; layoutKey: string; spatialVideo?: SourceSpatialVideo };
  expiresAtMs?: number;
  startPaused?: boolean;
  protectedContent?: boolean;
  groupTransport?: PresentationTransport;
  isLive?: boolean;
  url: string; title: string; hasAudio: boolean; contentType?: string; extension?: string; startTime: number;
  fallbackUrl?: string; streamStripStats?: SourceStreamStripStats;
  rangeHeaders?: SourceMediaRangeHeaders;
  matroskaWindows?: SourceMatroskaWindows;
  renewMatroskaWindows?: () => Promise<SourceMatroskaWindows | undefined>;
  subtitleFonts?: SubtitleFontList;
  hidePreviews?: boolean;
  audioIndex?: number; audioIndices: readonly number[]; isHls?: boolean; playMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode';
  externalAudio?: readonly SourceExternalAudioFile[];
  decoderTracks?: import('@mediamanager/plugin-sdk').SourcePreparedStream['decoderTracks'];
  audioTracks?: readonly SourceAudioTrack[];
  subtitleIndices?: readonly number[];
  externalSubtitles?: readonly { index: number; url: string; format: RemoteCaption['format']; title?: string; language?: string;
    vobSub?: RemoteCaption['vobSub'] }[];
}

export async function playNetworkMovie(surface: HTMLDivElement, stage: HTMLElement, movie: NetworkMovie, signal: AbortSignal,
  onError: (message: string) => void, onSubtitleError: (message: string) => void = onError) {
  if (movie.localRecovery === 'hls') {
    const playlist = await confirmHls(movie.url, signal).catch(reason => {
      signal.throwIfAborted();
      if (reason instanceof Error && /^media-http-[45]\d\d$/.test(reason.message)) throw reason;
      return false;
    });
    if (!playlist) throw Error('media-format');
    movie = { ...movie, extension: 'm3u8', contentType: 'application/vnd.apple.mpegurl', isHls: true, matroskaWindows: undefined };
  }
  const split = movie.separateVideo?.find(entry => entry.qualityId === movie.selectedQualityId);
  const splitAudio = split && movie.audioIndices.map(index => movie.audioTracks?.find(track => track.index === index) ?? { index });
  if (movie.separateVideo && (!split || !splitAudio?.length || movie.protectedContent)) throw Error('unsupported');
  const ordinal = movie.audioIndex === undefined ? -1 : movie.audioIndices.indexOf(movie.audioIndex);
  const preferredAudio = !movie.isHls && ordinal >= 0 && movie.audioIndices.length > 1
    ? { ordinal, count: movie.audioIndices.length, decoderAvailable: !!movie.extension && browserDecoderAvailable() } : undefined;
  const timedTracks = !movie.protectedContent && !movie.isLive && !movie.isHls &&
    ['mp4', 'm4v', 'mov', '3gp'].includes(movie.extension?.toLowerCase() ?? '') &&
    movie.subtitleIndices?.some(id => !movie.externalSubtitles?.some(file => file.index === id)) && browserDecoderAvailable();
  const files = movie.playMethod === 'DirectPlay' && !movie.protectedContent && !movie.isLive ? movie.externalAudio : undefined;
  const companions = movie.playMethod === 'DirectPlay' && !movie.protectedContent && !movie.isLive ? movie.decoderTracks?.audioFiles : undefined;
  const selectedFile = companions && audioFileAt(companions, movie.audioIndex);
  let cluster: Awaited<ReturnType<typeof openMatroskaWindows>>;
  if (!files?.length && movie.matroskaWindows && movie.rangeHeaders && movie.extension === 'mkv' && movie.playMethod === 'DirectPlay' && !movie.contentType) {
    try {
      const engine = await loadPlaybackDecoder();
      if (engine.IOLoader?.CustomIOLoader) cluster = await openMatroskaWindows({
        descriptor: movie.matroskaWindows, rangeHeaders: movie.rangeHeaders, audioIndices: movie.audioIndices, selectedAudioIndex: movie.audioIndex, signal,
        originalUrl: movie.url, renew: movie.renewMatroskaWindows,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MediaHttpError) throw error;
    }
  }
  async function open(input: string, filtered = cluster) {
    let opening = true;
    const playback = await openMedia(surface, stage, { input: split?.url ?? input, title: movie.title,
      software: movie.localRecovery === 'software',
      extension: split?.extension ?? movie.extension ?? movie.contentType?.match(/^video\/(mp4|webm|ogg)\b/i)?.[1],
      protectedContent: movie.protectedContent,
      // Share the playback demuxer's index even when a server advertises
      // thumbnails. A single missing sheet may need one of these keyframes.
      cuePreviews: !split && !movie.protectedContent && !movie.isLive && !movie.hidePreviews && !movie.isHls && movie.playMethod === 'DirectPlay' && movie.extension === 'mkv'
        && typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function',
      rangeHeaders: movie.rangeHeaders,
      rangeFallback: !filtered && !split && movie.fallbackUrl && input !== movie.fallbackUrl
        ? { url: movie.fallbackUrl, selected() {
            streamStripStats = { deliveryMode: 'server', fallbackReason: 'Preferred stream route unavailable during a range read' };
          } } : undefined,
      libraryAudio: splitAudio ? [{ file: { directoryKey: '.', pathKey: 'audio', input }, ext: movie.extension,
        tracks: splitAudio }] : files?.length ? [
        ...(movie.audioIndices.length ? [{ file: { directoryKey: '.', pathKey: 'video', input }, ext: movie.extension, containerIndices: true,
          tracks: movie.audioIndices.map(index => movie.audioTracks?.find(track => track.index === index) ?? { index }) }] : []),
        ...files.map(({ format, tracks, url }) => ({ file: { directoryKey: '.', pathKey: String(tracks[0]!.index), input: url },
          ext: format, tracks })),
      ] : undefined,
      selectedFile, discoverTracks: !!movie.decoderTracks, startTime: movie.startTime,
      audioIndex: movie.isHls || selectedFile || movie.audioIndex === -1 ? undefined : movie.audioIndex,
      isHls: movie.isHls, playMethod: movie.playMethod,
      cluster: filtered, isLive: movie.isLive, groupTransport: movie.groupTransport, startPaused: movie.startPaused,
      native: !split && !timedTracks && movie.contentType ? { contentType: movie.contentType, hasAudio: movie.hasAudio,
        crossOrigin: 'anonymous', preferredAudio, groupTransport: movie.groupTransport, startPaused: movie.startPaused } : undefined,
    }, signal, message => {
      if (!opening || !movie.fallbackUrl && !filtered || message.startsWith('media-http-')) onError(message);
    }, selectedFile && { directoryKey: '.', pathKey: String(selectedFile.number),
      input: selectedFile.file.url, extension: selectedFile.file.format }, []);
    opening = false;
    return playback;
  }
  let session: FilePlayback;
  let streamStripStats = movie.streamStripStats;
  if (!cluster && movie.matroskaWindows?.expiresAtMs) {
    streamStripStats = { deliveryMode: 'server', fallbackReason: 'Matroska windows unavailable' };
  }
  try { session = await open(movie.url); }
  catch (error) {
    if (signal.aborted || files?.length || !movie.fallbackUrl && !cluster || mediaFailureCode(error)?.startsWith('media-http-')) throw error;
    cluster = undefined;
    session = await open(movie.fallbackUrl ?? movie.url);
    if (movie.fallbackUrl) streamStripStats = serverStreamFallback();
    else if (movie.matroskaWindows?.expiresAtMs) streamStripStats = { deliveryMode: 'server', fallbackReason: 'Matroska decoder fallback' };
  }
  if (companions?.length) {
    const active = session.audio;
    const original = selectedFile ? session.originalTracks ?? [] : active?.tracks ?? [];
    const rows = decoderAudioRows(companions, original, file => file === selectedFile?.number ? active?.tracks : undefined);
    if (!original.length) rows.unshift({ index: -1, title: t('common:off') });
    const current = new Map<number, number>();
    active?.tracks.forEach((track, ordinal) => current.set(selectedFile ? audioFileIndex(selectedFile.number, ordinal)
      : track.index ?? ordinal, track.id));
    session.changeAudioFile = index => audioFileAt(companions, index)?.number !== selectedFile?.number;
    session.audio = {
      tracks: rows.map(track => ({ ...track, id: track.index })),
      selected() {
        const selected = active?.selected();
        for (const [index, id] of current) if (id === selected) return index;
        return -1;
      },
      async select(index) {
        const id = current.get(index);
        if (id === undefined || !active) throw Error('Audio file switch required');
        await active.select(id);
      },
      delay: active?.delay,
    };
  }
  const remoteCaptions: RemoteCaption[] = (movie.externalSubtitles ?? []).map((entry, position) => ({
    index: entry.index, url: entry.url, format: entry.format, language: entry.language, vobSub: entry.vobSub, rangeHeaders: movie.rangeHeaders,
    label: mediaTrackLabel({ title: entry.title, language: entry.format === 'sami' ? undefined : entry.language }, position + 1),
  }));
  const list = movie.subtitleFonts;
  if (list) {
    const embedded = session.loadSubtitleFonts;
    const originalFile = movie.playMethod === 'DirectPlay' && !split && !movie.isHls && !movie.isLive;
    session.loadSubtitleFonts = async owner => readFallbackSubtitleFonts(await embedded?.(owner) ?? [], list, owner,
      undefined, originalFile, movie.rangeHeaders);
  }
  const playback = await withSubtitleOverlays(session, surface, [], signal, onSubtitleError, remoteCaptions,
    !movie.protectedContent && !movie.groupTransport);
  const player = withOrderedSeeks({ ...playback, switchAudioRequiresNewSession: Boolean(cluster), statistics() {
    const observed = cluster?.stats();
    const mode = observed?.deliveryMode;
    const deliveryMode = mode === 'server' || mode === 'proxy-via-server' || mode === 'redirect-302' || mode === 'redirect-proxy' || mode === 'client-proxy'
      ? mode : streamStripStats?.deliveryMode;
    return { ...playback.statistics(), streamStripStats: observed && deliveryMode ? { ...observed, deliveryMode } : streamStripStats };
  } }, signal);
  if (split) {
    player.renditions = separateVideoRenditions({ ...movie, qualities: movie.qualities ?? [], selectedQualityId: split.qualityId },
      async variant => {
        await session.replaceVideo!(variant.url, variant.extension, binding => {
          Object.assign(session, binding);
          Object.assign(player, binding);
        });
        if (!signal.aborted) await player.captions?.rebind?.().catch(() => onSubtitleError(t('library:trackError')));
      }, signal);
  }
  return player;
}

interface MediaInput {
  software?: boolean;
  selectedFile?: ReturnType<typeof audioFileAt>;
  discoverTracks?: boolean;
  libraryAudio?: Parameters<typeof openHybridPlayback<EngineInput>>[0]['libraryAudio'];
  protectedContent?: boolean;
  groupTransport?: PresentationTransport;
  startPaused?: boolean;
  cuePreviews?: boolean;
  rangeHeaders?: SourceMediaRangeHeaders;
  rangeFallback?: DirectRangeFallback;
  isLive?: boolean;
  input: File | string; title: string; startTime?: number; extension?: string; audioTrackCount?: number; audioIndex?: number;
  isHls?: boolean; playMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode';
  cluster?: Awaited<ReturnType<typeof openMatroskaWindows>>;
  native?: Omit<NativePlaybackSource, 'url' | 'metadata' | 'textTracks' | 'startTime'>;
}

async function openMedia(surface: HTMLDivElement, stage: HTMLElement, media: MediaInput, owner: AbortSignal,
  onError: (message: string) => void, companion: AssociatedAudioFile<File | string> | undefined, captions: readonly LocalCaption[]): Promise<FilePlayback> {
  // Interrupt a stalled probe, first frame or initial seek before libmedia
  // can report a format failure. Once playing, let the session owner sample
  // its last position and release the decoder through the normal stop path.
  const interrupted = new AbortController();
  const signal = AbortSignal.any([owner, interrupted.signal]);
  let ready = false;
  const readFailed = (error: MediaHttpError) => {
    if (signal.aborted) return;
    if (ready) onError(error.message);
    else interrupted.abort(error);
  };
  const { input, title, native } = media;
  const software = media.software ? { enableHardware: false, enableWebCodecs: false, checkUseMSE: () => false } : undefined;
  const canChangeSpeed = !media.groupTransport && !media.isLive;
  const matroska = media.extension?.toLowerCase() === 'mkv' || typeof input !== 'string' && /\.mkv$/i.test(input.name);
  const adaptive = !!media.isHls || media.extension === 'mpd' || media.extension === 'm3u8';
  const preferMediaSource = matroska && !software && !media.isLive && !media.protectedContent &&
    (typeof MediaSource === 'function' || 'ManagedMediaSource' in window);
  // Seek the demuxer before attaching MSE. Starting at zero and immediately clearing both
  // SourceBuffers can stall a resumed MKV before the first frame at the requested position.
  const startAtMs = (media.selectedFile || media.cluster || preferMediaSource && !media.libraryAudio) && media.startTime && media.startTime > 0
    ? BigInt(Math.round(media.startTime * 1000)) : undefined;
  const shaderSignal = shaderLifetime(surface, signal, media.protectedContent);
  const filterLife = new AbortController();
  const stopFilters = () => filterLife.abort();
  if (shaderSignal.aborted) stopFilters();
  else shaderSignal.addEventListener('abort', stopFilters, { once: true, signal: filterLife.signal });
  function cuePreview(player?: EnginePlayer): MatroskaPreviewSource | undefined {
    if (!player || !collectCues) return;
    const selected = player.getSelectedVideoStreamId();
    const index = player.getStreams().find(stream => stream.id === selected)?.matroskaPreview;
    if (!index) return;
    if (file && file.size === index.fileSize) return { file, index, signal, bufferedCue: player.bufferedCue.bind(player) };
    if (media.cuePreviews) return { index, signal,
      trackClock: media.cluster?.trackClock,
      bufferedRange: media.cluster?.bufferedRange ?? direct?.bufferedRange,
      previewRange: media.cluster?.previewRange ?? direct?.previewRange,
      bufferedCue: player.bufferedCue.bind(player) };
  }
  let direct: Awaited<ReturnType<typeof openDirectMatroska>>;
  let probed = false;
  // A decoder retry still belongs to the same movie. Keep the validated
  // route, file version and loaded ranges until the playback session ends.
  async function prepareDirect(Engine: EngineConstructor) {
    if (probed || typeof input !== 'string' || !matroska || media.playMethod !== 'DirectPlay' || media.cluster ||
      media.isLive || media.protectedContent || adaptive || !Engine.IOLoader?.CustomIOLoader || !Engine.IOLoader.FetchIOLoader) return;
    // An unseekable source can still play sequentially. A stalled probe must
    // release this session before the source offers another signed stream.
    try {
      direct = await openDirectMatroska(input, Engine.IOLoader.FetchIOLoader, signal, fetch, media.rangeFallback, media.rangeHeaders);
    } catch (reason) {
      signal.throwIfAborted();
      if (reason instanceof MediaHttpError) throw reason;
      throw Error('media-open');
    }
    signal.throwIfAborted();
    probed = true;
  }
  function started(session: FilePlayback): FilePlayback {
    ready = true;
    return direct ? { ...session, async destroy() { direct?.close(); await session.destroy(); } } : session;
  }
  function decoderInput(Engine: EngineConstructor): EngineInput {
    const { CustomIOLoader, FileIOLoader } = Engine.IOLoader ?? {};
    if (!CustomIOLoader) return input;
    if (typeof input !== 'string' && FileIOLoader) return broadcastRecording(input, CustomIOLoader, FileIOLoader, signal) ?? input;
    return (media.cluster ?? direct)?.createLoader(CustomIOLoader, readFailed) ?? input;
  }
  const file = typeof input === 'string' ? undefined : input;
  const collectCues = Boolean(media.cuePreviews || file && matroska) && typeof VideoDecoder === 'function';
  const format = media.isHls || media.extension === 'm3u8' ? 'HLS' : media.extension === 'mpd' ? 'DASH'
    : media.extension?.toUpperCase() ?? 'AV';
  const serverPipeline = media.playMethod === 'DirectStream' ? t('player:serverDirectStream', { format })
    : media.playMethod === 'Transcode' ? t('player:serverTranscode', { format }) : undefined;
  const loadOptions: MediaLoadOptions | undefined = typeof input === 'string'
    ? {
        ext: media.extension,
        isLive: media.isLive ?? (media.isHls ? false : undefined),
        nativeHlsUrl: media.isHls ? input : undefined,
        // A direct URL can redirect to a dead host. Give the library a chance to offer recovery.
        ioLoaderOptions: media.playMethod === 'DirectPlay' && !media.isLive && !media.isHls && media.extension !== 'mpd'
          ? { retryCount: 3 } : undefined,
        http: { credentials: 'omit', referrerPolicy: 'no-referrer' },
      }
    : undefined;
  const fontLoader = (streams: () => readonly { mediaType: string; metadata: Record<string, unknown> }[]) =>
    file
      ? (fontSignal: AbortSignal) => readSubtitleFonts(file, streams(), fontSignal)
      : (typeof input === 'string' && !media.isLive && !media.isHls
        ? (fontSignal: AbortSignal) => readRemoteSubtitleFonts(
            media.cluster?.readAttachmentRange ?? direct?.readAttachmentRange ?? input, streams(), fontSignal, undefined, media.rangeHeaders)
        : undefined);
  const textTracks = captions.map(({ input, label, language }) => {
    const url = () => /\.srt$/i.test(input.name) ? subRipToWebVtt(input) : utf8WebVtt(input);
    const readFailed = () => { if (!signal.aborted) onError(t('player:subtitleReadFailed', { name: label })); };
    return { url, label, language, onError: readFailed };
  });
  const allowBroadcast = !media.protectedContent && typeof OffscreenCanvas === 'function';
  async function loadPlayer(Engine: EngineConstructor, checkUseMSE?: () => boolean) {
    adoptPreparedAudioContext(Engine);
    const externalSubtitles = [];
    for (const { url, label, language, onError: readFailed } of textTracks) {
      const source = await url().catch(readFailed);
      signal.throwIfAborted();
      if (source) externalSubtitles.push({ source, title: label, lang: language });
    }
    const host = surface.ownerDocument.createElement('div');
    host.className = 'engine-surface';
    surface.append(host);
    const player = new Engine({ container: host, wasmBaseUrl: engineBase.href.replace(/\/$/, ''), checkUseMSE,
      delegateBitmapSubtitles: !media.protectedContent, delegateDvbSubtitles: !media.protectedContent,
      delegateTeletextSubtitles: allowBroadcast, delegateClosedCaptions: allowBroadcast,
      delegateAribSubtitles: !media.protectedContent && typeof OffscreenCanvas === 'function'
        && typeof createImageBitmap === 'function' && typeof Path2D === 'function',
      delegateXsubSubtitles: !media.protectedContent, delegateDocumentSubtitles: !media.protectedContent, ...software });
    try {
      await waitForMedia(player.load(decoderInput(Engine), { ...loadOptions,
        formatOptions: { deferFontAttachments: true, collectCuePreviews: collectCues }, externalSubtitles }), signal);
      signal.throwIfAborted();
      return { host, player };
    } catch (error) {
      try { await player.destroy(); } finally { host.remove(); }
      if (!signal.aborted && error instanceof Error && !(error instanceof DOMException)) {
        const status = !file && /(?:http(?: status)?|status(?: code)?)[:= ]+([45]\d\d)\b/i.exec(error.message);
        if (status) throw Error('media-http-' + status[1]);
        if (/analyze stream failed|unsupported format|probe format|open demuxer/i.test(error.message) ||
            file && /open stream failed/i.test(error.message)) throw Error(file ? 'media-decoder' : 'media-format');
        if (/loader open|open (?:input|stream)|failed to fetch/i.test(error.message)) throw Error('media-open');
      }
      throw error;
    }
  }
  async function playHybrid(Engine: EngineConstructor, audio: AssociatedAudioFile<EngineInput>,
    prepared?: { host: HTMLDivElement; player: EnginePlayer; audioIndex?: number }): Promise<FilePlayback> {
    adoptPreparedAudioContext(Engine);
    const volumes = new Map<EnginePlayer, number>();
    let opening = true;
    // A server can list both container tracks and separate files. Only the
    // container audio demuxer may reuse the video's verified byte windows.
    const libraryAudio = media.libraryAudio?.map(group => group.containerIndices && group.file.input === input && direct
      ? { ...group, file: { ...group.file, input: decoderInput(Engine) } } : group);
    const hybrid = await openHybridPlayback({ container: surface, presentationContainer: stage, video: input, audio, libraryAudio, loadOptions, signal,
      groupTransport: media.groupTransport, startAtMs,
      preparedVideo: prepared && { ...prepared, subtitles: prepared.player.getStreams().some(s => s.mediaType === 'Subtitle') },
      metadata: { title }, createPlayer: options => {
        const player = new Engine({ ...options, ...software, wasmBaseUrl: engineBase.href.replace(/\/$/, '') });
        if ((media.groupTransport || media.startPaused) && opening) { volumes.set(player, player.getVolume()); player.setVolume(0); }
        return player;
      } });
    let releaseText: (() => void) | undefined;
    const abort = () => { void destroy().catch(error => onError(error instanceof Error ? error.message : String(error))); };
    const releaseHybrid = async () => { signal.removeEventListener('abort', abort); releaseText?.(); await hybrid.destroy(); };
    const destroy = () => { stopFilters(); return releaseHybrid(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      // Separate demuxers assign their own stream IDs to the same container track.
      const index = media.libraryAudio ? media.audioIndex : prepared?.audioIndex;
      const initial = media.selectedFile ? hybrid.tracks[media.selectedFile.ordinal] :
        index !== undefined ? hybrid.tracks.find(track => track.index === index) : hybrid.tracks[0];
      if (!initial) throw Error(t('player:audioUnavailable'));
      let selected = initial.id;
      await hybrid.play(selected);
      if (media.libraryAudio && media.startTime) await hybrid.seek(media.startTime);
      opening = false;
      if (media.groupTransport || media.startPaused) {
        await hybrid.pause();
        for (const [player, volume] of volumes) player.setVolume(volume);
      }
      signal.throwIfAborted();
      let video = surface.querySelector('video')!;
      let visual = new AbortController();
      const visualTargets = () => {
        const lifetime = AbortSignal.any([filterLife.signal, visual.signal]);
        return { video, shaderTarget: webShaderTarget(video, lifetime), maskSource: browserMaskSource(video, lifetime) };
      };
      const choices = prepared && engineCaptions(prepared.player, prepared.host,
        allowBroadcast ? Engine.Events.SUBTITLE_STREAMS_CHANGE : undefined);
      if (!choices?.tracks.length) releaseText = attachVideoTextTracks(video, textTracks);
      const audioTracks = { tracks: hybrid.tracks, selected: () => selected,
        async select(id: number) { await hybrid.selectAudio(id); selected = id; }, delay: hybrid.setAudioDelay };
      const filterTarget = browserPlaybackFilters({ video, pcm: hybrid.getPcmOutput, lifetime: filterLife.signal });
      return { filterTarget, ...visualTargets(),
        originalTracks: media.selectedFile && prepared ? playerAudioTracks(prepared.player).tracks : undefined,
        levels: browserLevels({ engine: hybrid, hasAudio: true, canChangeSpeed, signal: filterLife.signal }),
        chapters: hybrid.chapters, cuePreview: cuePreview(prepared?.player), destroy,
        replaceVideo(input, extension, commit) {
          return hybrid.replaceVideo(input, extension, element => {
            visual.abort();
            visual = new AbortController();
            video = element;
            filterTarget?.attachVideo(video);
            commit(visualTargets());
          });
        },
        loadSubtitleFonts: fontLoader(() => hybrid.getVideoStreams()), statistics() {
        return { ...surfaceStatistics(video, t('player:companionAudio')), ...hybrid.getPlaybackPaths(), syncErrorMs: hybrid.getSyncErrorMs(),
          audioTrack: selectedAudioLabel(audioTracks) };
      }, captions: choices?.tracks.length ? choices : videoCaptions(video, signal) ?? choices, audio: audioTracks,
        play: () => hybrid.play(selected), pause: hybrid.pause, seek: hybrid.seek, setImmersive: hybrid.setImmersive,
        state: () => ({ time: video.currentTime, duration: hybrid.duration(), paused: video.paused, ended: video.ended }) };
    } catch (error) { await releaseHybrid(); throw error; }
  }
  if (companion || media.libraryAudio?.length) {
    if (!browserDecoderAvailable()) throw Error('media-audio-output');
    const Engine = await loadPlaybackDecoder();
    signal.throwIfAborted();
    try {
      const prepare = Boolean(media.libraryAudio || media.selectedFile || !native);
      if (prepare) await prepareDirect(Engine);
      return started(await playHybrid(Engine, companion ?? media.libraryAudio![0]!.file,
        prepare ? await loadPlayer(Engine, () => true) : undefined));
    } catch (error) {
      stopFilters();
      direct?.close();
      signal.throwIfAborted();
      throw error;
    }
  }
  const type = native?.contentType.split(';', 1)[0];
  const url = typeof input === 'string' ? input : URL.createObjectURL(type && input.type !== type ? input.slice(0, input.size, type) : input);
  const preferManifestEngine = adaptive && !media.protectedContent && browserDecoderAvailable() &&
    (typeof MediaSource !== 'undefined' || 'ManagedMediaSource' in window);
  try {
    const selected = await openWebPlayback({ container: surface, presentationContainer: stage, signal,
      preferManifestEngine,
      native: !software && native ? { ...native, url, startTime: media.startTime, metadata: { title }, textTracks, seekable: !media.isLive } : undefined,
      openEngine: async function openEngine(failure?: string, retryMuxed = false): Promise<FilePlayback> {
        if (typeof input === 'string' && !media.extension) throw new Error('unsupported');
        const Engine = await loadPlaybackDecoder();
        signal.throwIfAborted();
        await prepareDirect(Engine);
        const { host, player } = await loadPlayer(Engine, failure === undefined ? undefined : () => false);
        let embeddedIndex: number | undefined, initialAudioId: number | undefined;
        try {
          // Check after demuxing so silent files still play. Starting the audio
          // pipeline without Web Audio can leave its startup promise pending.
          if (!browserDecoderAvailable() && player.getStreams().some(stream => stream.mediaType === 'Audio'))
            throw Error('media-audio-output');
          if (media.audioIndex !== undefined) {
            initialAudioId = player.getStreams().find(stream => stream.mediaType === 'Audio' && stream.index === media.audioIndex)?.id;
          }
          if (!retryMuxed && !software && failure === undefined && !media.isLive && !media.isHls && media.extension !== 'mpd' && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function') {
            // iPad Safari can play MSE audio directly to the system mixer even
            // after connecting a MediaElementAudioSourceNode. Control PCM instead.
            const id = player.getHybridAudioStreamId(appleTouchBrowser() && !media.protectedContent);
            if (id !== -1) embeddedIndex = initialAudioId !== undefined ? media.audioIndex : player.getStreams().find(stream => stream.id === id)?.index;
          }
        } catch (error) {
          try { await player.destroy(); } finally { host.remove(); }
          throw error;
        }
        if (embeddedIndex !== undefined) {
          try {
            return await playHybrid(Engine, { directoryKey: '.', pathKey: file?.webkitRelativePath || title, input: decoderInput(Engine) },
              { host, player, audioIndex: embeddedIndex });
          } catch (reason) {
            signal.throwIfAborted();
            if (appleTouchBrowser()) return openEngine(undefined, true);
            return openEngine(file ? String(reason) : t('player:hybridUnavailable'));
          }
        }
        const preferMSE = preferMediaSource && failure === undefined;
        let paused = true, ended = false, closing: Promise<void> | undefined;
        let destroyPlayer = () => player.destroy();
        // Encrypted playback can still seek after pixel access and filters have been revoked.
        const lifetime = new AbortController();
        if (signal.aborted) lifetime.abort();
        else signal.addEventListener('abort', () => lifetime.abort(), { once: true, signal: lifetime.signal });
        const navigation = engineNavigation(lifetime.signal, timestamp => seekMedia(player, timestamp, lifetime.signal));
        // AVPlayer ignores pause in live mode, even when it renders into an MSE video.
        const capabilities = player.isLive() ? { pausable: false, seekable: false } : undefined;
        const presentation = createPlaybackPresentation(stage, {
          play: () => player.play(), pause: () => player.pause(), seek: navigation.seek,
          ...media.groupTransport, ...capabilities,
          position: () => Number(player.currentTime) / 1000, duration: () => Number(player.getDuration()) / 1000,
          playbackRate: () => player.getPlaybackRate(),
        }, { title });
        const releaseEngine = () => closing ??= (async () => {
          lifetime.abort(); presentation.destroy();
          try { await destroyPlayer(); } finally { host.remove(); }
        })();
        const destroy = () => { stopFilters(); return releaseEngine(); };
        try {
          player.on(Engine.Events.PLAYED, () => { ended = false; paused = false; presentation.setPlaying(true); });
          player.on(Engine.Events.PAUSED, () => { paused = true; presentation.setPlaying(false); });
          player.on(Engine.Events.SEEKED, presentation.updatePosition);
          player.on(Engine.Events.ENDED, () => { ended = true; paused = true; presentation.setPlaying(false); });
          let opening = true, failedToOpen = false;
          player.on(Engine.Events.ERROR, () => {
            if (lifetime.signal.aborted) return;
            if (opening) failedToOpen = true;
            else onError('media-decoder');
          });
          presentation.activate();
          const volume = media.groupTransport || media.startPaused ? player.getVolume() : undefined;
          if (volume !== undefined) player.setVolume(0);
          if (startAtMs !== undefined) await waitForMedia(navigation.seekMilliseconds(startAtMs), signal);
          const openingSignal = preferMSE ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : signal;
          await waitForMedia(player.play({ video: true, audio: true, subtitle: true, audioStreamId: initialAudioId, preferMSE }), openingSignal);
          const video = player.isMSE() ? host.querySelector('video') ?? undefined : undefined;
          if (preferMSE && video) {
            const ready = new AbortController();
            try {
              const error = new Promise<never>((_, reject) => {
                video.addEventListener('error', () => reject(video.error), { signal: ready.signal });
              });
              if (video.error || failedToOpen) throw Error('media-decoder');
              await waitForMedia(Promise.race([waitForFirstFrame(video, ready.signal), error]), openingSignal);
            } finally { ready.abort(); }
          }
          if (volume !== undefined) { await player.pause(); player.setVolume(volume); }
          signal.throwIfAborted();
          const audio = playerAudioTracks(player);
          destroyPlayer = audio.destroy;
          if (video && !player.isLive()) navigation.watchMediaSource(video);
          const audioControls = video ? { ...audio, select: (id: number) => navigation.change(() => audio.select(id)) } : audio;
          // A software canvas keeps its original viewport until the renderer
          // redraws it, including the cached frame when rotation happens paused.
          if (!player.isMSE() && player.getSelectedVideoStreamId() >= 0) {
            const resize = new ResizeObserver(() => {
              const { clientWidth, clientHeight } = host;
              if (!lifetime.signal.aborted && clientWidth && clientHeight) player.resize(clientWidth, clientHeight);
            });
            resize.observe(host);
            lifetime.signal.addEventListener('abort', () => resize.disconnect(), { once: true });
          }
          const manifest = adaptive
            ? await waitForMedia(player.getVideoList(), signal) : undefined;
          if (failedToOpen) throw Error('media-decoder');
          opening = false;
          function bufferedSeconds() {
            if (video) {
              const remaining = bufferedAhead(video);
              if (remaining !== undefined) return remaining;
            }
            const stats = player.getStats();
            return stats.videoEncodeFramerate > 0 ? stats.videoPacketQueueLength / stats.videoEncodeFramerate : 0;
          }
          const variants = manifest && createRenditions(manifest.list, manifest.selectedIndex, (index, mode) => navigation.change(async () => {
            const remaining = Number(player.getDuration() - player.currentTime) / 1000;
            // Demux and decoder queues can already contain the entire title even when
            // MSE reports a short buffer. A manual VOD lock must replace those frames now.
            const smooth = !!media.isLive || (mode === 'automatic' && !paused && remaining > bufferedSeconds() + 0.5);
            await waitForMedia(player.selectVideo(index, smooth, false), lifetime.signal);
            const after = await waitForMedia(player.getVideoList(), lifetime.signal);
            if (after.selectedIndex !== index) throw new Error('Video rendition switch failed');
          }), lifetime.signal);
          if (variants) {
            let last = player.currentTime;
            const timer = window.setInterval(() => {
              const position = player.currentTime;
              const stalled = position === last;
              last = position;
              if (paused || ended || lifetime.signal.aborted) return;
              const buffer = bufferedSeconds();
              if (!media.isLive && Number(player.getDuration() - position) / 1000 <= buffer + 0.5) return;
              void variants.sample({ bitsPerSecond: player.getStats().bandwidth * 8, bufferedSeconds: buffer,
                stalled: stalled && buffer < 0.5 }).catch(() => { /* Keep the last confirmed variant on a transient fetch failure. */ });
            }, 1000);
            lifetime.signal.addEventListener('abort', () => window.clearInterval(timer), { once: true });
          }
          return { video, renditions: variants?.controls, cuePreview: cuePreview(player),
            levels: browserLevels({ engine: player, element: player.isMSE() ? video : undefined,
              hasAudio: player.getSelectedAudioStreamId() !== -1, canChangeSpeed, signal: filterLife.signal,
              updatePosition: presentation.updatePosition }),
            filterTarget: browserPlaybackFilters({ video, lifetime: filterLife.signal,
              elementAudio: player.isMSE() && player.getSelectedAudioStreamId() >= 0 ? video : undefined,
              pcm: player.isMSE() ? undefined : () => decodedPcmOutput(player) }),
            shaderTarget: player.getSelectedVideoStreamId() >= 0
              ? webShaderTarget(host, shaderSignal, () => Number(player.getStats().videoFrameRenderCount)) : undefined,
            maskSource: player.getSelectedVideoStreamId() >= 0 ? browserMaskSource(host, shaderSignal) : undefined,
            subtitleFrame: player.isMSE() ? undefined : softwareSubtitleFrame(player), chapters: engineChapters(player.getChapters?.()),
            destroy, loadSubtitleFonts: fontLoader(() => player.getStreams()), statistics() {
            const audioTrack = selectedAudioLabel(audio);
            const video = host.querySelector('video');
            const stats = player.getStats();
            const paths = { ...player.getPlaybackPaths?.(), videoCodec: stats.videocodec, audioCodec: stats.audiocodec, audioTrack };
            if (player.isMSE() && video) return { ...surfaceStatistics(video, serverPipeline ?? t('player:mediaSource')), ...paths };
            const fallback = failure === 'first-frame-timeout' ? t('player:firstFrameTimeout') : failure;
            return { pipeline: serverPipeline ?? t('player:softwareDecoder'), fallback, ...paths, width: stats.width, height: stats.height,
              frames: Number(stats.videoFrameRenderCount), dropped: stats.videoFrameDropCount };
          }, audio: audio.tracks.length > (media.discoverTracks ? 0 : 1) && audio.selected() !== -1 ? audioControls : undefined,
            captions: engineCaptions(player, host, allowBroadcast ? Engine.Events.SUBTITLE_STREAMS_CHANGE : undefined),
            play: () => player.play(), pause: () => player.pause(), setImmersive: presentation.setImmersive,
            seek: navigation.seek,
            state: () => ({ time: Number(player.currentTime) / 1000, duration: Number(player.getDuration()) / 1000, paused, ended, ...capabilities }) };
        } catch (error) {
          const retry = preferMSE && (player.isMSE() || error instanceof DOMException && error.name === 'TimeoutError');
          await releaseEngine();
          signal.throwIfAborted();
          if (retry && !(error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name))) {
            return openEngine(error instanceof FirstFrameTimeout || error instanceof DOMException && error.name === 'TimeoutError'
              ? 'first-frame-timeout' : t('player:decoderFailed'));
          }
          throw error;
        }
      } });
    const session: FilePlayback = selected.route === 'engine' ? selected.session : {
      levels: browserLevels({ element: selected.video, hasAudio: !!native?.hasAudio, canChangeSpeed, signal: filterLife.signal }),
      filterTarget: browserPlaybackFilters({ video: native?.contentType.startsWith('video/') ? selected.video : undefined,
        elementAudio: native?.hasAudio ? selected.video : undefined, lifetime: filterLife.signal }),
      video: native?.contentType.startsWith('video/') ? selected.video : undefined,
      shaderTarget: native?.contentType.startsWith('video/') ? webShaderTarget(selected.video, shaderSignal) : undefined,
      maskSource: native?.contentType.startsWith('video/') ? browserMaskSource(selected.video, shaderSignal) : undefined,
      statistics: () => ({ ...surfaceStatistics(selected.video, serverPipeline ?? t('player:browserElement')), mediaType: native?.contentType,
        audioTrack: selectedAudioLabel(selected.audio) }),
      hasUnlistedAudioTracks: () => (media.audioTrackCount ?? 0) > Math.max(1, selected.audio?.tracks.length ?? 0),
      audio: selected.audio,
      captions: videoCaptions(selected.video, signal),
      play: selected.play, pause: async () => selected.video.pause(), seek: async t => { selected.video.currentTime = t; },
      state: () => ({ time: selected.video.currentTime, duration: selected.video.duration, paused: selected.video.paused, ended: selected.video.ended }),
      setImmersive: selected.setImmersive, destroy: async () => { stopFilters(); selected.destroy(); },
      systemFullscreen: selected.supportsSystemFullscreen ? selected.systemFullscreen : undefined,
      pictureInPicture: selected.supportsPictureInPicture ? selected.pictureInPicture : undefined,
    };
    try {
      signal.throwIfAborted();
      if (!file && session.captions && session.captions.selected() !== -1) await waitForMedia(session.captions.select(-1), signal);
      if (selected.route === 'engine' && startAtMs === undefined && media.startTime && media.startTime > 0) await waitForMedia(session.seek(media.startTime), signal);
      signal.throwIfAborted();
    } catch (error) { await session.destroy(); throw error; }
    if (!file) return started(session);
    ready = true;
    return { ...session, async destroy() { try { await session.destroy(); } finally { URL.revokeObjectURL(url); } } };
  } catch (error) {
    stopFilters();
    direct?.close();
    if (file) URL.revokeObjectURL(url);
    signal.throwIfAborted();
    throw error;
  }
}
