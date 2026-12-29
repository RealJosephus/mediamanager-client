import { maximumPlaybackRate, playbackLevels, type LevelController, type PlaybackLevels } from '@mediamanager/app-state/playback-levels';
import { alignMusicDecoder } from '@mediamanager/app-state/music-playback';
import { nativePreviews } from '@mediamanager/app-state/native-previews';
import { defaultSubtitleLayout, manifestSubtitle, resolveManifestSubtitle, type SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { mediaFailureCode, serverStreamFallback } from '@mediamanager/app-state/video';
import { nativeStartupFallback } from '@mediamanager/app-state/playback-recovery';
import { invoke } from '@tauri-apps/api/core';
import { nativeRenditions, separateVideoRenditions } from '@mediamanager/app-state/renditions';
import { nativeMovieStage, runNative } from './native-stage';
import { controlSubtitles } from './native-subtitles';
import { loadNativeFonts } from '../../tauri/playback/subtitle-fonts';
import { readLibraryAsset } from './library-asset';
import { mapSourceTracks } from '@mediamanager/host-core/decoder-tracks';
import { nativeFilterTarget, type FilterTarget } from '@mediamanager/host-core/playback-filters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';
import { shaderHardwareTier, supportsShaderTier, type ShaderTier } from '@mediamanager/host-core/video-shaders';
import type { ShaderTarget } from './video-shader-target';
import { mediaTrackLabel } from '@mediamanager/i18n';
import { nativeCompanionAudio, nativeLibraryAudio, type LibraryAudioBinding } from '../../tauri/playback/library-audio';
import { nativeDirectVideoProfiles } from '../../tauri/playback/library-profiles';
import { embeddedSubtitles, samiChoice, samiOwner, subtitleSource, type PlaybackTracks, type SamiChoice, type TrackKind } from '../../tauri/playback/tracks';
import { downloadKey } from './native-downloads';
import type { DownloadKey } from './offline-media';
import type { NetworkMovie } from './file-player';
import type { LibraryPlaybackBackend, LibraryPlayer } from './library-movie-player';
import type { PlaybackStatistics } from './playback-statistics';
import type { TransportState } from './transport';
import type { SourceVideoLimits } from '@mediamanager/plugin-sdk';
import { allowsDepthFromSource, type SavedHeadsetLayout } from './headset-layout';
import type { MaskFrameSource } from './video-mask-plan';

export interface NativePlaybackStatus extends TransportState {
  title: string | null;
  videoLimits?: SourceVideoLimits;
  immersiveActive?: boolean; immersiveAvailable?: boolean; spatialDepthAvailable?: boolean;
  documentRevision?: number; layoutPending?: boolean; savedLayout?: SavedHeadsetLayout;
  stereoMode?: string; projectionMode?: string; displayAspect?: number; hasSubtitles?: boolean;
  networkPlaybackError?: string; headsetViewFailed?: boolean;
  buffering?: boolean;
  trackRevision?: number;
  subtitleCollision?: boolean;
  subtitleRows?: number;
  headsetSubtitles?: { primary: number; secondary: number; primaryDelay: number; secondaryDelay: number; layout?: SubtitleLayout };
  levels?: PlaybackLevels;
  musicFrom?: number | null;
  videoMaskProviders?: string[];
  playbackFilters?: PlaybackFilterKind[];
  videoShaderAvailable?: boolean;
  videoShaderTier?: ShaderTier;
  appleSilicon?: boolean;
  shaderAdapter?: string;
  pictureInPictureAvailable?: boolean;
  pictureInPictureActive?: boolean;
  keepControlsVisible?: boolean;
  safeAreaPixels?: { top: number; right: number; bottom: number; left: number };
}

export function openNativePreview(revision: number) {
  return nativePreviews({ revision, read: (id, request) => invoke<string>('timeline_preview', { revision: id, request }) });
}

export async function readNativeStatistics(): Promise<PlaybackStatistics> {
  const { output, ...details } = await invoke<Omit<PlaybackStatistics, 'pipeline'> & { output: string | null }>('playback_statistics');
  return { ...details, pipeline: output ? 'libmpv · ' + output : 'libmpv' };
}

export function nativeMaskSource(revision?: number, providers?: readonly string[]): MaskFrameSource | undefined {
  if (!revision || !providers?.length) return;
  return { kind: 'native', providers, update: message => runNative(() => invoke<void>('update_foreground_mask', {
    revision, update: JSON.stringify(message),
  })) };
}

function delay(signal: AbortSignal, milliseconds: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
    function abort() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function nativePlaybackFilters(status: NativePlaybackStatus) {
  const revision = status.trackRevision;
  if (!revision || !status.playbackFilters?.length) return;
  return nativeFilterTarget(status.playbackFilters, request => runNative(() => invoke<string>('playback_filter', { revision, request })));
}

export function nativeShaderTarget(status: NativePlaybackStatus): ShaderTarget | undefined {
  const revision = status.trackRevision;
  if (!revision || !status.videoShaderAvailable) return;
  const tier = status.videoShaderTier ?? (status.appleSilicon ? 'hq' : shaderHardwareTier(status.shaderAdapter ?? '', true, false));
  const set = (pluginId: string, assets: readonly string[]) => runNative(() => invoke<void>('set_video_shaders', {
    revision, selection: JSON.stringify({ pluginId, assets }),
  }));
  return { backend: 'mpv', tier: async () => tier, async apply(plan, _allowSdr, signal) {
    signal.throwIfAborted();
    if (!supportsShaderTier(tier, plan.tier)) throw new Error('Shader unavailable on this adapter');
    const applied = set(plan.pluginId, plan.glsl);
    signal.addEventListener('abort', () => { void set('', []).catch(() => {}); }, { once: true });
    await applied;
  } };
}

// A single native picture sits behind the WebView. Serialize layout changes
// across episode changes, dropping intermediate scroll positions when busy.
type Viewport = Parameters<NonNullable<LibraryPlaybackBackend['presentInline']>>[0];
let nextViewport: Viewport | undefined;
let moving = false;
async function presentInline(bounds: Viewport) {
  nextViewport = bounds;
  if (moving) return;
  moving = true;
  try {
    while (nextViewport !== undefined) {
      const current: Viewport = nextViewport;
      nextViewport = undefined;
      await invoke('playback_viewport', { bounds: current }).catch(() => {
        // The window can go away while an outstanding position is in flight.
      });
    }
  } finally { moving = false; }
}

export const nativeLibraryPlayback: LibraryPlaybackBackend = {
  nativeSurface: true,
  presentInline: new URLSearchParams(location.search).has('mobile') ? presentInline : undefined,
  supportedTypes: () => [],
  decoderAvailable: () => true,
  directVideoProfiles: nativeDirectVideoProfiles,
  videoLimits: () => runNative(async () => (await invoke<NativePlaybackStatus>('playback_status')).videoLimits),
  open: (_surface, _stage, movie, signal, onError, onTrackError) => openNative(movie, signal, onError, onTrackError),
  openOffline: (item, signal, onError) => openNative({ local: { key: downloadKey(item), expected: item.playbackRevision }, title: item.title, startTime: item.position,
    playMethod: 'DirectPlay', hasAudio: true, audioIndices: [] }, signal, onError),
};

// Both the initial open and subsequent clock polls can surface the same
// native error. A generic 'playback' code would authorize another negotiation.
function nativePlaybackFailure(reason: unknown) {
  const media = mediaFailureCode(reason);
  if (media) return media;
  const code = reason instanceof Error ? reason.message : reason;
  return typeof code === 'string' && ['expired', 'forbidden', 'unauthorized', 'configuration-changed', 'playback-limit'].includes(code)
    ? code : 'native-playback-unavailable';
}

type NativeInput = Omit<NetworkMovie, 'url'> & ({ url: string; local?: never } | { local: { key: DownloadKey; expected: string }; url?: never });
export async function openNative(movie: NativeInput, signal: AbortSignal, onError: (message: string) => void,
  onTrackError?: (message: string) => void,
  site?: { tabId: string; url: string; stage: typeof nativeMovieStage }): Promise<LibraryPlayer> {
    let status: NativePlaybackStatus = { title: movie.title, time: movie.startTime, duration: 0, paused: true, ended: false };
    let tracks: PlaybackTracks = { revision: 0, tracks: [] };
    let rendition: ReturnType<typeof nativeRenditions>, lastSample = 0;
    let maskSource: MaskFrameSource | undefined;
    let filterTarget: FilterTarget | undefined;
    let shaderTarget: ShaderTarget | undefined;
    let levels: LevelController | undefined;
    let streamStripStats = movie.streamStripStats;
    let timer: number | undefined;
    let closed = false, fullscreen = false;
    let fonts: { revision: number; controller: AbortController; ready: Promise<void> } | undefined;
    function updateFonts() {
      if (fonts && (status.ended || status.trackRevision !== fonts.revision)) {
        fonts.controller.abort();
        fonts = undefined;
      }
      const { revision } = tracks;
      if (!revision || status.trackRevision !== revision || fonts || closed || status.ended || signal.aborted
        || !movie.subtitleFonts || movie.isLive || movie.protectedContent || selected('subtitle') <= 0 && selected('secondary') <= 0) return;
      const controller = new AbortController();
      const ready = loadNativeFonts(AbortSignal.any([signal, controller.signal]), {
        list: movie.subtitleFonts,
        originalFile: movie.playMethod === 'DirectPlay' && !movie.separateVideo && !movie.isHls && !movie.matroskaWindows,
        read: (url, owner) => readLibraryAsset(url, false, owner),
        encode(bytes) {
          let text = '';
          for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
          return btoa(text);
        },
        send: command => controlSubtitles(revision, command),
      });
      fonts = { revision, controller, ready };
    }
    const headsetTitle = movie.headsetMovie?.spatialVideo?.fileName ?? movie.title;
    const bindAudio = (request: LibraryAudioBinding) => invoke<string>('load_library_audio', { ...request });
    const libraryAudio = movie.playMethod === 'DirectPlay' && !movie.protectedContent && !movie.isLive
      ? movie.decoderTracks?.audioFiles.length ? nativeCompanionAudio(movie.decoderTracks.audioFiles, bindAudio)
        : movie.externalAudio?.length ? nativeLibraryAudio(movie.externalAudio, movie.audioIndices, movie.audioTracks ?? [], bindAudio)
        : undefined : undefined;
    let audioSelection = movie.audioIndex;
    const grant = movie.headsetMovie && !movie.separateVideo && !libraryAudio && !movie.protectedContent && !movie.isLive && !movie.groupTransport ? {
      sessionId: movie.headsetMovie.sessionId, layoutKey: movie.headsetMovie.layoutKey,
      allowsDepth: allowsDepthFromSource(headsetTitle, movie.headsetMovie.spatialVideo?.packing),
    } : undefined;
    const delays = { audio: 0, subtitle: 0, secondary: 0 };
    let clockChanged: (() => void) | undefined;
    let expiresAtMs = movie.expiresAtMs;
    let external = movie.externalSubtitles ?? [];
    const externalIds = new Map<number, number>();
    const sourceIndex = (id: number, attached = externalIds) => [...attached].find(([, native]) => native === id)?.[0];

    async function readStatus() {
      const previous = status;
      status = await invoke<NativePlaybackStatus>('playback_status');
      if (status.networkPlaybackError) throw new Error(nativePlaybackFailure(status.networkPlaybackError));
      if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) throw new Error('expired');
      const revision = status.trackRevision;
      const values = status.levels && { ...status.levels, rate: movie.isLive || movie.groupTransport ? undefined : status.levels.rate };
      if (!revision || !values) levels = undefined;
      else if (!levels || previous.trackRevision !== revision) {
        levels = playbackLevels(values, maximumPlaybackRate, (key, value) =>
          command(() => invoke<void>('playback_level', { revision, key, value })));
      } else levels.refresh(values);
      if (previous.trackRevision !== status.trackRevision || previous.playbackFilters?.join('/') !== status.playbackFilters?.join('/')) {
        filterTarget = movie.protectedContent ? undefined : nativePlaybackFilters(status);
      }
      if (previous.trackRevision !== status.trackRevision || previous.videoShaderAvailable !== status.videoShaderAvailable
        || previous.shaderAdapter !== status.shaderAdapter || previous.videoShaderTier !== status.videoShaderTier
        || previous.appleSilicon !== status.appleSilicon) shaderTarget = movie.protectedContent ? undefined : nativeShaderTarget(status);
      if (previous.trackRevision !== status.trackRevision || previous.videoMaskProviders?.join('/') !== status.videoMaskProviders?.join('/')) {
        maskSource = movie.protectedContent ? undefined : nativeMaskSource(status.trackRevision, status.videoMaskProviders);
      }
      if (status.trackRevision && status.trackRevision !== tracks.revision) {
        const oldTracks = tracks;
        const oldExternal = new Map(externalIds);
        tracks = await invoke<PlaybackTracks>('playback_tracks');
        if (!tracks.revision || tracks.revision !== status.trackRevision) { tracks = oldTracks; return; }
        rendition = tracks.manifest && nativeRenditions(tracks.manifest, tracks.revision, signal, async (revision, id) => {
          await command(async () => {
            await invoke('select_rendition', { revision, id });
            tracks = await invoke<PlaybackTracks>('playback_tracks');
          });
          return tracks.revision === revision ? tracks.manifest : undefined;
        });
        if (libraryAudio && audioSelection !== undefined) {
          const id = await libraryAudio.resolve(audioSelection, tracks);
          if (selected('audio') !== id) await setTrack('audio', id);
        }
        externalIds.clear();
        if (oldTracks.revision && (oldTracks.tracks.some(item => item.kind === 'subtitle') || external.length)) {
          // A replacement surface owns fresh mpv ids. Resolve embedded streams by
          // source index, and fetch both external streams from the renewed grant.
          const revision = tracks.revision;
          const returned = status.headsetSubtitles;
          if (returned) {
            delays.subtitle = returned.primaryDelay;
            delays.secondary = returned.secondaryDelay;
          }
          if (selected('subtitle') > 0) await invoke('select_playback_track', { revision, kind: 'subtitle', id: 0 });
          if (selected('secondary') > 0) await controlSubtitles(revision, { action: 'select', id: 0 });
          for (const slot of [0, 1] as const) {
            const requested = slot ? returned?.secondary : returned?.primary;
            // Headset ids -2 and -3 refer to the granted sidecars by their
            // original slots. They are never external stream ordinals.
            const old = oldTracks.tracks.find(track => track.kind === 'subtitle' && (requested === undefined
              ? slot ? track.selectedSecondary : track.selected
              : requested === -2 ? track.selected : requested === -3 ? track.selectedSecondary : track.id === requested));
            if (!old) continue;
            const channel = samiChoice(oldTracks, oldExternal, old.id);
            const index = channel?.index ?? sourceIndex(old.id, oldExternal);
            const ordinal = external.findIndex(track => track.index === index);
            const candidates = embeddedSubtitles(tracks, externalIds);
            const binding = { isHls: !!movie.isHls, extension: movie.extension, mediaSourceId: movie.mediaSourceId };
            const rendition = manifestSubtitle(binding, embeddedSubtitles(oldTracks, oldExternal), old.id);
            const id = index !== undefined ? ordinal < 0 ? undefined : -2 - ordinal
              : rendition ? resolveManifestSubtitle(binding, candidates, rendition)
              : candidates.find(track => old.sourceIndex === undefined ? track.id === old.id : track.sourceIndex === old.sourceIndex)?.id;
            if (id === undefined) onTrackError?.('subtitle');
            else await selectCaption(slot, id, channel).catch(() => onTrackError?.('subtitle'));
          }
          if (delays.subtitle !== (tracks.subtitleDelayMs ?? 0))
            await invoke('playback_track_delay', { revision, kind: 'subtitle', milliseconds: delays.subtitle });
          if (delays.secondary !== (tracks.secondarySubtitleDelayMs ?? 0))
            await controlSubtitles(revision, { action: 'delay', milliseconds: delays.secondary });
          const layout = returned?.layout ?? oldTracks.subtitleLayout;
          if (layout) await controlSubtitles(revision, { action: 'layout', layout });
          await readTracks(revision);
        }
        if (delays.audio) await invoke('playback_track_delay', { revision: tracks.revision, kind: 'audio', milliseconds: delays.audio });
      }
      updateFonts();
      if (rendition && !status.paused && !status.ended && status.trackRevision && performance.now() - lastSample >= 1000) {
        lastSample = performance.now();
        const sample = await invoke<PlaybackTracks>('playback_tracks');
        if (sample.manifest && sample.revision === tracks.revision
          && (movie.isLive || status.duration - status.time > sample.manifest.bufferedSeconds + 0.5)) {
          // A switch goes through the serialized command queue after this observation completes.
          void rendition.sample(sample.manifest).catch(() => {});
        }
      }
    }
    async function open(url?: string, video?: string, seconds = movie.startTime) {
      signal.throwIfAborted();
      if (movie.expiresAtMs !== undefined && (!Number.isSafeInteger(movie.expiresAtMs) || Date.now() >= movie.expiresAtMs))
        throw new Error('expired');
      if (movie.local) await invoke('open_downloaded', movie.local);
      else await invoke('open_network', { site: site && { tabId: site.tabId, url: site.url, video, nativeAgent: navigator.userAgent },
        media: { url, title: movie.title, seconds, paused: true, expiresAtMs: movie.expiresAtMs,
        protectedContent: movie.protectedContent, headsetMovie: grant, mediaReferrer: movie.mediaReferrer,
        sourcePluginId: movie.sourcePluginId, localRecovery: movie.localRecovery } });
      const deadline = performance.now() + 20000;
      do {
        signal.throwIfAborted();
        await readStatus();
        if (status.trackRevision && status.trackRevision === tracks.revision) {
          if (!site) return;
          const stats = await readNativeStatistics();
          if (stats.width && stats.height && status.duration > 0) return;
        }
        await delay(signal, 100);
      } while (performance.now() < deadline);
      throw new Error('media-open');
    }
    function selected(kind: TrackKind | 'secondary') {
      return tracks.tracks.find(track => kind === 'secondary' ? track.selectedSecondary : track.kind === kind && track.selected)?.id ?? -1;
    }
    async function readTracks(revision: number) {
      const current = await invoke<PlaybackTracks>('playback_tracks');
      if (current.revision !== revision) throw new Error('The selected media has changed');
      tracks = current;
    }
    async function setTrack(kind: TrackKind, id: number) {
      const revision = tracks.revision;
      await invoke('select_playback_track', { revision, kind, id });
      await readTracks(revision);
    }
    function selectedCaption(slot: 0 | 1) {
      const id = selected(slot ? 'secondary' : 'subtitle');
      const index = sourceIndex(id);
      const ordinal = index === undefined ? -1 : external.findIndex(track => track.index === index);
      return ordinal < 0 ? id : -2 - ordinal;
    }
    async function selectCaption(slot: 0 | 1, id: number, restored?: SamiChoice) {
      const revision = tracks.revision;
      const channel = restored ?? samiChoice(tracks, externalIds, id);
      if (id < -1 || channel) {
        const track = channel ? external.find(entry => entry.index === channel.index) : external[-2 - id];
        if (!track) throw new Error('Invalid subtitle track');
        const request = { source: subtitleSource(track, channel?.channel), title: track.title ?? '', language: track.language ?? '' };
        const nativeId = slot ? await controlSubtitles(revision, { action: 'load', ...request })
          : await invoke<number>('load_remote_subtitle', { subtitle: { revision, ...request } });
        if (!nativeId) throw new Error('Subtitle track unavailable');
        await readTracks(revision);
        if (selected(slot ? 'secondary' : 'subtitle') !== nativeId) throw new Error('Subtitle selection changed');
        externalIds.set(track.index, channel ? samiOwner(tracks, nativeId, channel) : nativeId);
        return;
      } else if (slot) await controlSubtitles(revision, { action: 'select', id: id === -1 ? 0 : id });
      else await invoke('select_playback_track', { revision, kind: 'subtitle', id: id === -1 ? 0 : id });
      await readTracks(revision);
      if (selectedCaption(slot) !== id) throw new Error('Subtitle selection changed');
    }
    function readDelays() {
      delays.subtitle = tracks.subtitleDelayMs ?? 0;
      delays.secondary = tracks.secondarySubtitleDelayMs ?? 0;
    }
    function captionSlot(slot: 0 | 1) {
      return {
        selected: () => selectedCaption(slot),
        select: (id: number) => command(async () => { await selectCaption(slot, id); readDelays(); }),
        delay: (milliseconds: number) => slot ? command(async () => {
          await controlSubtitles(tracks.revision, { action: 'delay', milliseconds });
          delays.secondary = milliseconds;
        }) : delayTrack('subtitle', milliseconds),
      };
    }
    function command(operation: () => Promise<void>) {
      return session.command(async () => {
        if (!closed && !signal.aborted) { await operation(); await readStatus(); }
      });
    }
    function refresh() {
      return session.observe(async () => {
        if (!closed && !signal.aborted) { await readStatus(); clockChanged?.(); }
        return !!status.immersiveActive;
      });
    }
    function reportFailure(reason: unknown) {
      if (!closed && !signal.aborted) onError(nativePlaybackFailure(reason));
    }
    function headsetClock() {
      void refresh().catch(reportFailure);
    }
    function poll() {
      timer = window.setTimeout(() => {
        void refresh().then(() => { if (!closed && !signal.aborted) poll(); }, reportFailure);
      }, site && status.paused ? 750 : 200);
    }
    const split = separateVideoRenditions({ ...movie, qualities: movie.qualities ?? [], selectedQualityId: movie.selectedQualityId ?? '' },
      variant => command(async () => {
        if (site) {
          const playing = !status.paused;
          await open(movie.url, variant.url, status.time);
          if (playing) await invoke('set_paused', { paused: false });
          return;
        }
        await invoke('select_library_video', { revision: tracks.revision, url: variant.url });
      }), signal);
    const session = (site?.stage ?? nativeMovieStage)(async () => {
      const firstVideo = movie.separateVideo?.find(entry => entry.qualityId === split?.selected());
      try { await open(movie.url, site ? firstVideo?.url : undefined); }
      catch (error) {
        if (movie.local || libraryAudio || signal.aborted) throw error;
        const fallback = nativeStartupFallback(movie, error, !!movie.groupTransport);
        if (!fallback) throw error;
        await invoke('stop');
        await open(fallback);
        streamStripStats = serverStreamFallback();
      }
      if (movie.playMethod === 'Transcode' && movie.contentType?.startsWith('audio/') && movie.startTime > 0) {
        await alignMusicDecoder(movie.startTime, status, () => !signal.aborted,
          seconds => invoke('seek', { seconds }), async () => { await readStatus(); return status; }, ms => delay(signal, ms));
      }
      if (firstVideo && !site) {
        await invoke('select_library_video', { revision: tracks.revision, url: firstVideo.url });
      }
      if (!libraryAudio && movie.playMethod === 'DirectPlay' && !movie.separateVideo && movie.audioIndex !== undefined) {
        const audio = tracks.tracks.filter(track => track.kind === 'audio');
        const id = mapSourceTracks(audio, movie.decoderTracks ? undefined : movie.audioIndices,
          track => movie.isHls ? undefined : track.sourceIndex).get(movie.audioIndex);
        if (id !== undefined && id !== selected('audio')) await setTrack('audio', id);
      }
      signal.throwIfAborted();
      if (movie.musicGainDb && !movie.protectedContent) {
        await invoke('queue_music', { revision: status.trackRevision, url: '', gainDb: movie.musicGainDb });
      }
      if (!movie.groupTransport && !movie.startPaused) await invoke('set_paused', { paused: false });
      await readStatus();
    }, async () => {
      closed = true;
      fonts?.controller.abort();
      clearTimeout(timer);
      try { if (fullscreen) await invoke('fullscreen', { enabled: false }); }
      finally {
        const clock = await invoke<{
          trackRevision?: number; time: number | null; duration: number | null; paused: boolean; ended: boolean;
        } | null>('stop');
        // A flat decoder identifies the tracks it released. The immersive
        // process owns a session lease instead and never exports decoder IDs.
        if (clock && (clock.trackRevision === undefined ? grant : clock.trackRevision > 0 && clock.trackRevision === tracks.revision)
          && clock.time !== null && Number.isFinite(clock.time) && clock.time >= 0
          && (clock.duration === null || Number.isFinite(clock.duration) && clock.duration >= 0)
          && typeof clock.paused === 'boolean' && typeof clock.ended === 'boolean') {
          const { time, duration, paused, ended } = clock;
          status = { ...status, time, duration: duration ?? status.duration, paused, ended };
        }
      }
    });
    await session.open(signal);

    if (grant) window.addEventListener('quest-playback-clock', headsetClock, { signal });
    const delayTrack = (kind: TrackKind, milliseconds: number) => command(async () => {
      await invoke('playback_track_delay', { revision: tracks.revision, kind, milliseconds });
      delays[kind] = milliseconds;
    });
    poll();
    return {
      onClock(sample) { clockChanged = sample; },
      renewHeadsetStream(next, previous) {
        return runNative(async () => {
          if (!grant || grant.sessionId !== next.id || closed || signal.aborted || !status.immersiveActive ||
              status.ended || expiresAtMs !== previous || Date.now() >= previous || !next.expiresAtMs ||
              next.expiresAtMs <= previous || next.separateVideo || next.externalAudio?.length || next.isLive ||
              next.protectedContent || next.sourcePluginId !== movie.sourcePluginId || next.mediaReferrer !== movie.mediaReferrer ||
              next.audioIndices.length !== movie.audioIndices.length ||
              next.audioIndices.some((index, i) => index !== movie.audioIndices[i])) return false;
          const captions = (['subtitle', 'secondary'] as const).map(slot => {
            const id = selected(slot);
            const channel = samiChoice(tracks, externalIds, id);
            const index = channel?.index ?? sourceIndex(id);
            if (index === undefined) return;
            const entry = next.externalSubtitles.find(track => track.index === index);
            if (!entry || channel && entry.format !== 'sami') return null;
            return subtitleSource(entry, channel?.channel);
          });
          if (captions.includes(null)) return false;
          const result = await invoke<{ renewed: boolean }>('renew_headset_stream', {
            sessionId: grant.sessionId, previous, expiresAtMs: next.expiresAtMs, url: next.url,
            subtitleSource: captions[0],
            secondarySubtitleSource: captions[1],
          });
          if (!result.renewed || closed || signal.aborted) return false;
          expiresAtMs = next.expiresAtMs;
          external = next.externalSubtitles;
          streamStripStats = next.streamStripStats;
          return true;
        });
      },
      sampleMusicClock: () => session.command(readStatus),
      queueMusic: (revision, url, gainDb, _track, sourcePluginId) =>
        command(() => invoke('queue_music', { revision, url, gainDb, sourcePluginId })),
      get headset() {
        const revision = status.documentRevision;
        if (!grant || !status.immersiveAvailable || !revision) return;
        return { title: headsetTitle, packing: movie.headsetMovie?.spatialVideo?.packing,
          async enter(options: Record<string, unknown>) {
            if (options.subtitleDistanceMetres) {
              updateFonts();
              await fonts?.ready;
            }
            await session.requestHeadset(() => {
              signal.throwIfAborted();
              return invoke('enter_immersive', { ...options, sessionId: grant.sessionId, documentRevision: revision });
            });
            await refresh();
            return true;
          },
          async save(layout: SavedHeadsetLayout | null) {
            await command(() => invoke('save_headset_layout', { sessionId: grant.sessionId, documentRevision: revision, layout }));
            return !signal.aborted;
          },
        };
      },
      get chapters() { return tracks.chapters; },
      get renditions() { return split ?? rendition?.controls; },
      get pictureInPicture() {
        const revision = status.trackRevision;
        const exit = !!status.pictureInPictureActive;
        return status.pictureInPictureAvailable ? async () => {
          await command(() => invoke('picture_in_picture', { revision, exit, live: !!movie.isLive }));
          return true;
        } : undefined;
      },
      get levels() { return levels; },
      get nativeDisplay() { return status; },
      get nativePreview() {
        const revision = status.trackRevision;
        return revision && !movie.protectedContent && !movie.isLive && !movie.hidePreviews
          ? { revision, open: openNativePreview } : undefined;
      },
      get filterTarget() { return filterTarget; },
      get shaderTarget() { return shaderTarget; },
      get maskSource() { return maskSource; },
      async statistics() { return { ...await readNativeStatistics(), streamStripStats }; },
      get audio() {
        if (libraryAudio) return {
          tracks: libraryAudio.rows(tracks).map(track => ({ ...track, id: track.index })),
          selected: () => libraryAudio.selected(tracks) ?? -1,
          select: (index: number) => command(async () => {
            await setTrack('audio', await libraryAudio.resolve(index, tracks));
            audioSelection = index;
          }),
          delay: (ms: number) => delayTrack('audio', ms),
        };
        const entries = tracks.tracks.filter(track => track.kind === 'audio');
        if (!entries.length) return undefined;
        return {
          tracks: entries.map(track => ({ id: track.id, index: track.sourceIndex, title: track.title ?? undefined, language: track.language ?? undefined })),
          selected: () => selected('audio'),
          select: (id: number) => command(() => setTrack('audio', id)),
          delay: (milliseconds: number) => delayTrack('audio', milliseconds),
        };
      },
      get captions() {
        const embedded = embeddedSubtitles(tracks, externalIds).filter(track => !movie.decoderTracks || track.sourceIndex !== undefined);
        if (!embedded.length && !external.length) return undefined;
        return {
          tracks: [...embedded.map((track, ordinal) => ({ id: track.id, index: track.sourceIndex, label: mediaTrackLabel(track, ordinal + 1),
            title: track.title ?? undefined, language: track.language ?? undefined, forced: track.forced })),
            ...external.flatMap((track, ordinal): NonNullable<LibraryPlayer['captions']>['tracks'] => {
              const owner = externalIds.get(track.index);
              const group = tracks.tracks.find(row => row.kind === 'subtitle' && row.id === owner)?.sami?.group;
              const file = { id: -2 - ordinal, index: track.index, external: true,
                label: mediaTrackLabel(group === undefined ? track : { title: track.title }, embedded.length + ordinal + 1) };
              if (group === undefined) return [file];
              return tracks.tracks.filter(row => row.sami?.group === group).map(row => ({
                id: row.id === owner ? file.id : row.id, index: row.id === owner ? track.index : undefined,
                external: true, label: file.label + ' · ' + mediaTrackLabel(row, row.id), language: row.language ?? undefined,
                sami: { index: track.index, channel: row.sami!.channel },
              }));
            })],
          ...captionSlot(0),
          secondary: captionSlot(1),
          delayMs: (slot: 0 | 1) => slot ? delays.secondary : delays.subtitle,
          layout: () => tracks.subtitleLayout ?? defaultSubtitleLayout,
          collision: () => status.subtitleCollision ?? !!tracks.subtitleCollision,
          setLayout: (layout: SubtitleLayout) => command(async () => {
            const revision = tracks.revision;
            await controlSubtitles(revision, { action: 'layout', layout });
            await readTracks(revision);
          }),
          swap: () => command(async () => {
            const revision = tracks.revision;
            await controlSubtitles(revision, { action: 'swap' });
            await readTracks(revision);
            readDelays();
          }),
        };
      },
      play: () => command(() => invoke('set_paused', { paused: false })),
      pause: () => command(() => invoke('set_paused', { paused: true })),
      seek: seconds => command(() => invoke('seek', { seconds })),
      setImmersive(enabled) {
        void command(async () => {
          await invoke('fullscreen', { enabled });
          fullscreen = enabled;
        }).catch(() => onTrackError?.('fullscreen'));
      },
      state: () => status,
      destroy() {
        closed = true;
        fonts?.controller.abort();
        clearTimeout(timer);
        return session.close();
      },
    };
}
