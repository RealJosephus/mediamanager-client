import { rewindSubtitles, useRewindTrack } from '@mediamanager/app-state/rewind-subtitles';
import { maximumPlaybackRate, playbackLevels, type PlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import type { TrackDelays } from '@mediamanager/app-state/track-delay';
import type { LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import { matchingTier } from '@mediamanager/app-state/quality-preferences';
import { alignMusicDecoder, musicTrackClock, type MusicOutput } from '@mediamanager/app-state/music-playback';
import { watchStreamLease } from '@mediamanager/app-state/stream-lease';
import { useSegmentSkip, skipSegmentLabel } from '@mediamanager/app-state/timeline';
import { nativeRenditions, qualityMenu, retainVideoQuality, separateVideoRenditions, type Renditions } from '@mediamanager/app-state/renditions';
import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import { observeGroupPlayer } from './group-player';
import { sourceTracks } from './source-tracks';
import { diagnosticValue, formatMeasurement, formatPlaybackTime, videoOutputNotice } from '@mediamanager/i18n';
import { diagnosticId, episodeHeading, playbackFailureText, serverStreamFallback, streamMetrics } from '@mediamanager/app-state/video';
import { applyDecoderTracks, deviceTrackPreferences } from '@mediamanager/i18n/react';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useTvOverlay } from "./useTvOverlay";
import { Text } from './LocalizedText';
import { Animated, AppState, findNodeHandle, Platform, Pressable, type PressableInstance, StyleSheet, TVFocusGuideView, useTVEventHandler, View, type ViewProps } from "react-native";
import { Action, NavigationAction, TVControlsActive, focusBounds } from "./Action";
import { TVTimeline } from "./TVTimeline";
import { nativeLibraryAudio } from '../tauri/playback/library-audio';
import { PlaybackMenus, type SleepMenu, type LibraryAudioControls, type TrackControls } from "./PlaybackMenus";
import { ForegroundMask } from './ForegroundMask';
import type { TVMaskTarget } from './MaskedCommentWindow';
import type { MaskPlan } from '@mediamanager/host-core/video-mask';
import type { NativeMaskUpdate } from '../tauri/playback/foreground-mask';
import { usePlaybackPlugins } from './playback-plugins';
import { PlaybackFilters } from './PlaybackFilters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';
import { VideoShaders } from './VideoShaders';
import { DanmakuControls } from './DanmakuControls';
import { DanmakuOverlay, type CommentDisplay } from './DanmakuOverlay';
import type { CommentMedia } from './danmaku-media';
import type { ShaderTier } from '@mediamanager/host-core/video-shaders';
import { deviceVideoInput, type CachedMedia, type NetworkSurface } from "./media-files";
import type { SourceChapter, SourceExternalSubtitle, SourceMediaSegment, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import type { PlaybackTracks } from '../tauri/playback/tracks';

const outputs = { auto: "common:automatic", gpu: "player:gpu", direct: "player:decoderSurface" } as const;
type OutputMode = keyof typeof outputs;
const SEEK_ACCUMULATION_WINDOW_MS = 1000;

interface PlaybackHandle extends TrackControls, NetworkSurface {
  selectLibraryVideo(revision: number, url: string): Promise<void>;
  selectRendition(revision: number, id: number): Promise<void>;
  updateForegroundMask(revision: number, update: string): Promise<void>;
  playbackFilter(revision: number, request: string): Promise<string>;
  setVideoShaders(revision: number, selection: string): Promise<void>;
  loadLibraryAudio(revision: number, url: string): Promise<string>;
  loadRemoteSubtitle(revision: number, url: string, title: string, language: string): Promise<number>;
  playbackLevel(revision: number, key: keyof PlaybackLevels, value: number): Promise<void>;
  playbackState(includeStatistics: boolean): Promise<string>;
  setPaused(value: boolean | null): Promise<void>;
  seek(seconds: number): Promise<void>;
  queueMusic(revision: number, url: string, gainDb: number, sourcePluginId: string): Promise<void>;
  setVideoOutputMode(mode: OutputMode): Promise<void>;
}
export interface PlaybackState {
  levels?: PlaybackLevels;
  videoMaskProviders?: string[];
  playbackFilters?: PlaybackFilterKind[];
  videoShaderAvailable?: boolean;
  videoShaderTier?: ShaderTier;
  buffering?: boolean;
  error?: string;
  trackRevision?: number;
  musicFrom?: number | null;
  time: number;
  duration: number;
  seekable?: boolean;
  paused: boolean;
  ended: boolean;
  outputMode?: OutputMode;
  outputNotice?: string;
  statistics?: { output?: string; hardwareDecoder?: string; videoCodec?: string; context?: string; mediaType?: string;
    audioCodec?: string; audioOutput?: string; audioFormat?: string;
    colorMatrix?: string; colorLevels?: string; colorPrimaries?: string;
    width?: number; height?: number; sourceFps?: number; dropped?: number; transfer?: string };
}
export interface NetworkPlayback {
  bindTransport?(receive: (command: import('@mediamanager/app-state/library').DeviceTransport) => void): () => void;
  comments?: CommentMedia;
  group?: GroupPlayback;
  failed?(reason?: unknown, delays?: TrackDelays, levels?: PlaybackLevels): void;
  localRecovery?: import('@mediamanager/app-state/playback-recovery').LocalRecovery;
  stream: LibraryStream;
  subtitleTitles?: ReadonlyMap<number, string>;
  refreshStream?(id: string, deadline: number): Promise<LibraryStream>;
  position: number;
  paused?: boolean;
  levels?: PlaybackLevels;
  delays?: TrackDelays;
  restoreAudio?: number;
  restoreSubtitle?: number;
  switchStream?(change: { qualityId: string; audioIndex?: never } | { audioIndex: number; qualityId?: never }, delays: TrackDelays, levels?: PlaybackLevels): Promise<void>;
  audioOnly?: boolean;
  advance?: MusicOutput['advance'];
  trackDuration?: number;
  gainDb?: number;
  chapters?: readonly SourceChapter[];
  hideChapters?: boolean;
  reposition?(position: number): void;
  segments?: readonly SourceMediaSegment[];
  playbackSettings?: import('@mediamanager/plugin-sdk').SourcePlaybackSettings;
  timelinePreview?: SourceTimelinePreview;
  observe(state: PlaybackState, tracks: () => Promise<{ audio?: number; subtitle?: number }>): void;
}
export const supportsVideo = requireOptionalNativeModule("TVPlayback") !== null;
const Surface = supportsVideo ? requireNativeView<ViewProps & { ref?: Ref<PlaybackHandle>; source?: string; onSurfaceAttached(): void }>("TVPlayback") : null;

const styles = StyleSheet.create({
  audioSurface: { position: 'absolute', width: 1, height: 1 },
  transportGroup: { ...focusBounds, alignItems: "flex-start", gap: 8 },
  headerRow: { ...focusBounds, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16 },
  titleText: { flex: 1, flexShrink: 1, backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  scrimPill: { backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  errorBanner: { backgroundColor: "rgba(58, 18, 18, 0.92)", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6 },
  errorText: { color: "#ffd2cf" },
  tabularTime: { fontVariant: ["tabular-nums"], backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
});

interface VideoProps {
  item: CachedMedia; close: () => void; insets: { paddingHorizontal: number; paddingVertical: number };
  episode?: LibraryMovie;
  network?: NetworkPlayback;
  sleep?: SleepMenu;
  compactAudio?: boolean;
  audioContent?: (time: number, seek?: (time: number) => void) => ReactNode;
}

export function VideoPlayer(props: VideoProps) {
  const { network } = props;
  if (!network?.refreshStream || network.stream.expiresAtMs === undefined)
    return <PlayerSurface {...props} key={network?.stream.expiresAtMs} />;
  return <LeasedVideo key={network.stream.id} {...props} network={network} />;
}

function LeasedVideo(props: VideoProps & { network: NetworkPlayback }) {
  const [network, setNetwork] = useState<NetworkPlayback | undefined>(props.network);
  const close = useRef(props.close);
  close.current = props.close;
  const snapshot = useRef<{ state: PlaybackState; tracks: Parameters<NetworkPlayback['observe']>[1]; levels?: LevelController; delays: TrackDelays; qualityId?: string } | undefined>(undefined);
  useEffect(() => {
    if (!network?.refreshStream) return;
    let active = true;
    const stop = () => {
      if (!active) return;
      active = false;
      setNetwork(undefined);
      if (network.failed) network.failed('expired');
      else close.current();
    };
    const cancel = watchStreamLease(network.stream, network.refreshStream, next => {
      const current = snapshot.current;
      if (current?.state.ended) return stop();
      // Keep the old URL's cutoff in force while the native view supplies its track snapshot.
      const limit = setTimeout(stop, Math.max(0, network.stream.expiresAtMs! - Date.now()));
      void (current?.tracks() ?? Promise.resolve(undefined)).catch(() => undefined).then(tracks => {
        clearTimeout(limit);
        if (!active) return;
        const latest = snapshot.current;
        if (Date.now() >= network.stream.expiresAtMs! || latest?.state.ended) return stop();
        setNetwork({ ...network, stream: retainVideoQuality(next, latest?.qualityId),
          position: next.isLive ? 0 : latest?.state.time ?? network.position,
          paused: latest?.state.paused ?? network.paused, delays: latest?.delays ?? network.delays,
          levels: latest?.levels?.saved() ?? network.levels,
          restoreAudio: tracks?.audio ?? network.restoreAudio, restoreSubtitle: tracks?.subtitle ?? network.restoreSubtitle });
      });
    }, stop);
    return () => { active = false; cancel(); };
  }, [network]);
  if (!network) return null;
  return <PlayerSurface {...props} key={network.stream.expiresAtMs} network={network}
    item={{ ...props.item, uri: network.stream.url }} snapshot={snapshot} />;
}

function PlayerSurface({ item, episode, close, insets, sleep, network, compactAudio, audioContent, snapshot }: VideoProps & {
  snapshot?: { current: { state: PlaybackState; tracks: Parameters<NetworkPlayback['observe']>[1]; levels?: LevelController; delays: TrackDelays; qualityId?: string } | undefined };
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const metric = (value: number) => formatMeasurement(value, formatLocale);
  const surface = useRef<PlaybackHandle>(null);
  const device = useMemo(() => network ? undefined : deviceVideoInput(item), [network, item.uri, item.name]);
  const [surfaceAttached, setSurfaceAttached] = useState(false);
  const onSurfaceAttached = useCallback(() => setSurfaceAttached(true), []);
  const [state, setState] = useState<PlaybackState>();
  const [adaptiveRenditions, setRenditions] = useState<Renditions>();
  const playbackClock = useRef<PlaybackState | undefined>(undefined);
  const refreshClock = useRef<(() => void) | undefined>(undefined);
  const [pollError, setPollError] = useState("");
  const liveDeadline = useRef(0);
  const [commandError, setCommandError] = useState("");
  const [statistics, setStatistics] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [comments, setComments] = useState<CommentDisplay>();
  const [mask, setMask] = useState<{ revision: number; plan: MaskPlan }>();
  const [readyMask, setReadyMask] = useState<MaskPlan>();
  const [maskError, setMaskError] = useState(false);
  const maskQueue = useRef(Promise.resolve());
  const maskRevision = state?.trackRevision;
  const { allowed, plugins } = usePlaybackPlugins();
  const eligibleMasks = network?.stream.protectedContent ? undefined : state?.videoMaskProviders?.filter(id => allowed.has(id));
  const pluginKey = (slot: string) => JSON.stringify(plugins.filter(p => p.slot === slot && allowed.has(p.id)).map(p => p.id));
  const activePlan = mask && mask.revision === maskRevision && eligibleMasks?.includes(mask.plan.pluginId) ? mask.plan : undefined;
  useEffect(() => {
    if (mask && !activePlan) {
      setMask(undefined);
      setMaskError(mask.revision === maskRevision);
    }
  }, [mask, activePlan, maskRevision]);
  const maskTarget = useMemo<TVMaskTarget | undefined>(() => {
    if (!activePlan || !maskRevision) return;
    return { plan: activePlan, ready() { setReadyMask(activePlan); }, failed() { setMaskError(true); setMask(undefined); },
      update(message: NativeMaskUpdate) {
        const handle = surface.current;
        const task = maskQueue.current.then(() => {
          if (!handle) throw new Error('Foreground mask surface unavailable');
          return handle.updateForegroundMask(maskRevision, JSON.stringify(message));
        });
        maskQueue.current = task.catch(() => {});
        return task;
      } };
  }, [activePlan, maskRevision]);
  const [commentError, setCommentError] = useState(false);
  const showComments = useCallback((display: CommentDisplay | undefined) => {
    setCommentError(false); setComments(display);
    if (!display) setReadyMask(undefined);
  }, []);
  const commentFailed = useCallback(() => { setCommentError(true); setComments(undefined); }, []);
  const commentMedia = useMemo<CommentMedia | undefined>(() => network ? network.comments : {
    scope: 'local', localUri: device?.file, fingerprint: { title: item.name.replace(/\.[^.]+$/, ''), fileName: item.name },
  }, [network, device, item.name]);
  const [preferTransport, setPreferTransport] = useState(true);
  const [previewTime, setPreviewTime] = useState<number>();
  const [scrubbing, setScrubbing] = useState(false);
  // UIKit scores exits from the middle of the full-width seek bar. Keep
  // only the two row entry points eligible until the bar loses focus.
  const leavingTimeline = Platform.OS === 'ios' && scrubbing;
  const [localChapters, setLocalChapters] = useState<readonly SourceChapter[]>();
  const [optionsAnchor, setOptionsAnchor] = useState<number>();
  const playButton = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const playFocused = useRef(false);
  const [timelineAnchor, setTimelineAnchor] = useState<number>();
  const [transportAnchor, setTransportAnchor] = useState<number>();
  const attachPlay = useCallback((button: PressableInstance | null) => {
    playButton.current = button;
    setTransportAnchor(button ? findNodeHandle(button) ?? undefined : undefined);
  }, []);
  const pendingSeek = useRef<{ from: number; target: number; expiresAt: number } | null>(null);
  const remoteOpen = useRef<Promise<void> | null>(null);
  const triedFallback = useRef(false);
  const externalIds = useRef(new Map<number, number>());
  const trackRevision = useRef(0);
  const split = useMemo(() => {
    if (!network?.stream.separateVideo) return;
    const life = new AbortController();
    const controls = separateVideoRenditions(network.stream, async variant => {
      const handle = surface.current;
      if (!handle || !trackRevision.current) throw Error('Playback unavailable');
      await handle.selectLibraryVideo(trackRevision.current, variant.url);
    }, life.signal);
    return { controls, life };
  }, [network]);
  useEffect(() => () => split?.life.abort(), [split]);
  const renditions = split?.controls ?? adaptiveRenditions;
  const desiredAudio = useRef(network?.restoreAudio ?? network?.stream.audioIndex);
  const delays = useRef<TrackDelays>({ audio: network?.delays?.audio ?? 0, subtitle: network?.delays?.subtitle ?? 0 }).current;
  const levelState = useRef<{ revision: number; controller: LevelController } | undefined>(undefined);
  const nativeAudio = useMemo(() => {
    const s = network?.stream;
    if (s?.playMethod !== 'DirectPlay' || !s.externalAudio?.length || s.isLive || s.protectedContent) return;
    return nativeLibraryAudio(s.externalAudio, s.audioIndices, s.audioTracks, async ({ revision, url }) => {
      if (!surface.current) throw new Error(t('player:stateUnavailable'));
      return surface.current.loadLibraryAudio(revision, url);
    });
  }, [network, t]);
  const audioControls = useMemo<LibraryAudioControls | undefined>(() => {
    if (!network || !(nativeAudio || network.switchStream && (network.stream.serverAudioSelection ||
      network.stream.playMethod !== 'DirectPlay' && network.stream.audioTracks.length > 1))) return;
    return {
      tracks: network.stream.audioTracks,
      selected: list => nativeAudio ? nativeAudio.selected(list) : network.stream.audioIndex,
      async select(index, list) {
        if (!nativeAudio) {
          if (network.stream.audioIndex !== index) await network.switchStream?.({ audioIndex: index }, { ...delays }, levelState.current?.controller.saved());
          return;
        }
        const id = await nativeAudio.resolve(index, list);
        if (!surface.current) throw new Error(t('player:stateUnavailable'));
        await surface.current.selectPlaybackTrack(list.revision, false, id);
        desiredAudio.current = index;
      },
    };
  }, [network, nativeAudio, t, delays]);
  const group = network?.group;
  const groupPlayer = useMemo(() => group && observeGroupPlayer(group), [group]);
  useEffect(() => () => groupPlayer?.close(), [groupPlayer]);

  const loadExternal = useCallback(async (revision: number, subtitle: SourceExternalSubtitle) => {
    const handle = surface.current;
    if (!handle) throw new Error(t('player:stateUnavailable'));
    const known = externalIds.current.get(subtitle.index);
    if (known !== undefined) {
      await handle.selectPlaybackTrack(revision, true, known);
      return known;
    }
    const id = await handle.loadRemoteSubtitle(revision, subtitle.url, subtitle.title ?? '', subtitle.language ?? '');
    externalIds.current.set(subtitle.index, id);
    return id;
  }, [t]);

  const revision = state?.trackRevision;
  const rewind = useMemo(() => {
    if (!network?.playbackSettings?.showSubtitlesOnSkipBack || !network.stream.rewindSubtitles ||
        !revision || network.audioOnly || network.stream.isLive) return;
    return rewindSubtitles(network.stream.rewindSubtitles, async () => {
      const handle = surface.current;
      if (!handle) return;
      const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
      if (list.revision !== revision || surface.current !== handle) return;
      const { subtitle } = sourceTracks(list, network.stream, externalIds.current);
      const sidecar = (index: number) => network.stream.externalSubtitles.find(entry => entry.index === index);
      return {
        selected: subtitle.selected,
        selectable: index => subtitle.id(index) !== undefined || !!sidecar(index),
        async select(index) {
          if (handle !== surface.current) return;
          const external = sidecar(index);
          if (external) await loadExternal(revision, external);
          else await handle.selectPlaybackTrack(revision, true, subtitle.id(index)!);
          const next: PlaybackTracks = JSON.parse(await handle.playbackTracks());
          if (next.revision === revision && sourceTracks(next, network.stream, externalIds.current).subtitle.selected !== index)
            throw Error(t('library:trackError'));
        },
      };
    }, () => setCommandError(t('library:trackError')));
  }, [network, revision, loadExternal, t]);
  const temporary = useRewindTrack(rewind);
  const rewindRef = useRef(rewind);
  rewindRef.current = rewind;

  useEffect(() => {
    // Fabric can assign the React tag before Expo can resolve it to a native view.
    if (!surfaceAttached) return;
    pendingSeek.current = null;
    setPollError("");
    setCommandError("");
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const alignAudio = network?.audioOnly && network.stream.playMethod === 'Transcode' && network.position > 0;
    const normalize = network?.audioOnly && !network.stream.protectedContent && network.gainDb;
    const restoring = !!network?.levels || !!normalize || alignAudio || !!split || !!nativeAudio || !!delays.audio || !!delays.subtitle || network?.restoreAudio !== undefined || network?.restoreSubtitle !== undefined;
    const openPaused = !!group || restoring || !!network?.paused;
    const sourceOptions = { referrer: network?.stream.mediaReferrer ?? '', sourcePluginId: network?.stream.sourcePluginId ?? '',
      localRecovery: network?.localRecovery ?? '' };
    let reading = false, refreshPending = false;
    // A command can finish while a previous decoder snapshot is still in flight.
    // Read again after it settles without running track restoration twice.
    function refresh() {
      if (!active) return;
      clearTimeout(timer);
      if (reading) refreshPending = true;
      else void read();
    }
    async function read() {
      reading = true;
      let delay = 300;
      try {
        const handle = surface.current;
        if (handle) {
          if (network) {
            if (network.stream.isLive && !liveDeadline.current) liveDeadline.current = Date.now() + 30000;
            remoteOpen.current ??= handle.openNetwork(network.stream.url, item.name, network.position, openPaused,
              !!network.stream.protectedContent, sourceOptions);
            await remoteOpen.current;
          } else if (device?.open) {
            remoteOpen.current ??= device.open(handle);
            await remoteOpen.current;
          }
          let clock: PlaybackState = JSON.parse(await handle.playbackState(statistics));
          if (network && alignAudio && !trackRevision.current && clock.trackRevision) {
            clock = await alignMusicDecoder(network.position, clock, () => active && handle === surface.current,
              seconds => handle.seek(seconds), async () => JSON.parse(await handle.playbackState(statistics)));
          }
          if (!active) return;
          if (normalize && !trackRevision.current && clock.trackRevision) {
            await handle.queueMusic(clock.trackRevision, '', normalize, '');
            if (!active) return;
          }
          if (network?.advance?.(clock, (revision, url, gainDb, _track, sourcePluginId) =>
            handle.queueMusic(revision, url, gainDb, sourcePluginId ?? ''))) {
            delay = 100;
            return;
          }
          if (!network?.audioOnly && clock.trackRevision && clock.levels && typeof handle.playbackLevel === 'function') {
            const revision = clock.trackRevision;
            const next = { ...clock.levels, rate: group || network?.stream.isLive ? undefined : clock.levels.rate };
            if (levelState.current?.revision === revision) {
              levelState.current.controller.refresh(next);
            } else {
              const restore = levelState.current?.controller.saved() ?? network?.levels;
              const controller = playbackLevels(next, maximumPlaybackRate, async (key, value) => {
                if (surface.current !== handle) throw new Error(t('player:stateUnavailable'));
                await handle.playbackLevel(revision, key, value);
              });
              levelState.current = { revision, controller };
              if (restore) {
                await controller.update(restore);
                if (!active) return;
              }
            }
          }
          const value = network?.audioOnly ? musicTrackClock(clock, network.stream, network.trackDuration ?? 0) : clock;
          if (active && !network && value.trackRevision && !trackRevision.current) {
            const preferences = deviceTrackPreferences();
            if (preferences?.preferAudio || preferences?.preferSubtitles) {
              const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
              if (!active || list.revision !== value.trackRevision) return;
              await applyDecoderTracks(list.tracks, async (kind, id) => {
                if (active) await handle!.selectPlaybackTrack(list.revision, kind === 'subtitle', id);
              }, 0);
            }
            trackRevision.current = value.trackRevision;
          }
          if (active) {
            playbackClock.current = value;
            // Reopening the decoder temporarily clears the duration of the same cached file.
            // Keep its seek controls mounted so the remote retains its focused button.
            setState(previous => value.duration === 0 && !value.error && previous && previous.duration > 0
              ? { ...value, duration: previous.duration, seekable: previous.seekable }
              : value);
            if (value.error) throw new Error(value.error);
            groupPlayer?.observe(handle, value);
            if (network?.stream.isLive && !value.trackRevision && Date.now() >= liveDeadline.current) throw new Error('playback');
            if (network && (value.trackRevision || network.audioOnly && value.ended)) {
              let observed = value;
              if (value.trackRevision && value.trackRevision !== trackRevision.current) {
                const first = !trackRevision.current;
                externalIds.current.clear();
                if (split?.controls) {
                  const video = network.stream.separateVideo!.find(v => v.qualityId === split.controls!.selected())!;
                  await handle.selectLibraryVideo(value.trackRevision, video.url);
                  if (!active) return;
                }
                if (nativeAudio || first && restoring) {
                  const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
                  if (list.revision !== value.trackRevision) throw new Error(t('player:stateUnavailable'));
                  const mapped = sourceTracks(list, network.stream, externalIds.current);
                  if (nativeAudio && desiredAudio.current !== undefined) {
                    await handle.selectPlaybackTrack(list.revision, false, await nativeAudio.resolve(desiredAudio.current, list));
                  } else if (network.stream.playMethod === 'DirectPlay' && network.restoreAudio !== undefined) {
                    const id = mapped.audio.id(network.restoreAudio);
                    if (id !== undefined) await handle.selectPlaybackTrack(list.revision, false, id);
                  }
                  if (first && network.restoreSubtitle !== undefined) {
                    const external = network.stream.externalSubtitles.find(track => track.index === network.restoreSubtitle);
                    const id = mapped.subtitle.id(network.restoreSubtitle);
                    if (external) await loadExternal(list.revision, external);
                    else if (id !== undefined) await handle.selectPlaybackTrack(list.revision, true, id);
                  }
                }
                if (delays.audio) await handle.trackDelay(value.trackRevision, false, delays.audio);
                if (delays.subtitle) await handle.trackDelay(value.trackRevision, true, delays.subtitle);
                if (first && restoring && !network.paused && !group) {
                  await handle.setPaused(false);
                  observed = { ...value, paused: false };
                  if (active) setState(observed);
                }
                if (!active) return;
                trackRevision.current = value.trackRevision;
              }
              const readTracks = async () => {
                const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
                const mapped = sourceTracks(list, network.stream, externalIds.current);
                return { audio: nativeAudio ? nativeAudio.selected(list) : network.stream.playMethod === 'DirectPlay' ? mapped.audio.selected : network.stream.audioIndex,
                  subtitle: rewindRef.current ? rewindRef.current.persistent(mapped.subtitle.selected) : mapped.subtitle.selected };
              };
              if (snapshot) snapshot.current = { state: observed, tracks: readTracks, delays, levels: levelState.current?.controller, qualityId: split?.controls?.selected() };
              network.observe(observed, readTracks);
            }
          }
        }
      } catch (reason) {
        const handle = surface.current;
        if (active && handle && !nativeAudio && network?.stream.fallbackUrl && !triedFallback.current && !trackRevision.current) {
          triedFallback.current = true;
          remoteOpen.current = handle.openNetwork(network.stream.fallbackUrl, item.name, network.position, openPaused,
            !!network.stream.protectedContent, sourceOptions);
          void remoteOpen.current.catch(() => undefined);
        } else if (active) {
          setPollError(playbackFailureText(reason, !!network));
          network?.failed?.(reason, { ...delays }, levelState.current?.controller.saved());
        }
      } finally {
        reading = false;
        if (active) timer = setTimeout(read, refreshPending ? 0 : delay);
        refreshPending = false;
      }
    }
    refreshClock.current = refresh;
    void read();
    return () => { active = false; clearTimeout(timer); refreshClock.current = undefined; };
  }, [surfaceAttached, item.uri, item.name, network, device, statistics, t, group, groupPlayer, nativeAudio, loadExternal, split, delays]);

  // Direct streams can have extensionless URLs. Inspect the active decoder's
  // manifest instead of opening a second network request to guess its type.
  const manifestSource = !!device?.open || network?.stream.isHls || network?.stream.extension === 'mpd';
  useEffect(() => {
    setRenditions(undefined);
    const handle = surface.current;
    if (!manifestSource || !revision || !handle) return;
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function readManifest() {
      const current: PlaybackTracks = JSON.parse(await handle!.playbackTracks());
      return current.revision === revision ? current.manifest : undefined;
    }
    void readManifest().then(async manifest => {
      if (!manifest || life.signal.aborted) return;
      const adaptive = nativeRenditions(manifest, revision, life.signal, async (trackRevision, id) => {
        await handle.selectRendition(trackRevision, id);
        return readManifest();
      });
      if (!adaptive) return;
      const tier = network?.stream.preferredTier;
      const match = tier && matchingTier(adaptive.controls.options, tier);
      if (match) await adaptive.controls.select(match.id).catch(() => {});
      if (life.signal.aborted) return;
      setRenditions(adaptive.controls);
      async function sample() {
        const clock = playbackClock.current;
        if (life.signal.aborted) return;
        if (clock && !clock.paused && !clock.ended && adaptive?.controls.selected() === 'abr') {
          try {
            const observation = await readManifest();
            if (observation && (network?.stream.isLive || !!device?.open && !(clock.duration > 0) ||
              clock.duration - clock.time > observation.bufferedSeconds + 0.5)) {
              await adaptive.sample(observation);
            }
          } catch { /* Leave the confirmed rendition playing and retry on the next sample. */ }
        }
        if (!life.signal.aborted) timer = setTimeout(sample, 1000);
      }
      timer = setTimeout(sample, 1000);
    }).catch(() => { if (!life.signal.aborted) setCommandError(t('player:stateUnavailable')); });
    return () => { life.abort(); clearTimeout(timer); };
  }, [manifestSource, revision, network?.stream.isLive, network?.stream.preferredTier, item.uri, device, t]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", nextState => {
      if (nextState !== "active" && surface.current) {
        void surface.current.setPaused(true).catch(() => {});
      }
    });
    return () => subscription.remove();
  }, []);

  const error = commandError || pollError;
  const { opacity, wake: wakeOsd, inactive } = useTvOverlay(!network?.audioOnly && state && !state.paused && !state.ended &&
    !state.buffering && !error && !statistics && !scrubbing ? item.uri : undefined, menuOpen);
  const returnToPlay = useCallback(() => {
    wakeOsd();
    if (playFocused.current && !inactive) return;
    setPreferTransport(true);
    requestAnimationFrame(() => playButton.current?.requestTVFocus?.());
  }, [wakeOsd, inactive]);

  // React can remove the idle focus target while the two focus guides are
  // reattaching. Request focus after the transport is focusable again.
  useEffect(() => {
    if (inactive || !preferTransport || network?.audioOnly || !transportAnchor) return;
    const frame = requestAnimationFrame(() => playButton.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [inactive, preferTransport, network?.audioOnly, transportAnchor]);

  const command = useCallback((run: (handle: PlaybackHandle) => Promise<void>) => {
    wakeOsd();
    const handle = surface.current;
    if (!handle) return;
    void run(handle)
      .then(() => {
        if (handle !== surface.current) return;
        setCommandError(""); setPollError("");
        refreshClock.current?.();
      })
      .catch(reason => {
        if (handle === surface.current) setCommandError(playbackFailureText(reason, !!network));
      });
  }, [t, wakeOsd]);

  const canSeek = Boolean(!network?.stream.isLive && state && (network?.reposition || state.seekable !== false) && Number.isFinite(state.duration) && state.duration > 0);
  const dispatchFilter = useCallback(async (revision: number, request: string) => {
    if (!surface.current) throw new Error('Playback surface unavailable');
    return surface.current.playbackFilter(revision, request);
  }, []);
  const applyShader = useCallback(async (revision: number, selection: string) => {
    if (!surface.current) throw new Error('Video shader surface unavailable');
    await surface.current.setVideoShaders(revision, selection);
  }, []);
  const rawTime = state && Number.isFinite(state.time) && state.time > 0 ? state.time : 0;
  const duration = state && Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const back = network?.audioOnly ? 30 : network?.playbackSettings?.skipBackSeconds ?? 10;
  const forward = network?.audioOnly ? 30 : network?.playbackSettings?.skipForwardSeconds ?? 30;
  const seekTo = useCallback((seconds: number) => {
    if (!canSeek) return;
    pendingSeek.current = { from: rawTime, target: seconds, expiresAt: Date.now() + SEEK_ACCUMULATION_WINDOW_MS };
    if (network?.reposition) return network.reposition(seconds);
    command(handle => group ? group.request({ type: 'seek', position: seconds }) : handle.seek(seconds));
  }, [command, group, network, canSeek, rawTime]);
  const step = useCallback((delta: number) => {
    const pending = pendingSeek.current;
    const base = pending && Date.now() < pending.expiresAt &&
      (Math.abs(rawTime - pending.from) < 1 || Math.abs(rawTime - pending.target) < 0.1) ? pending.target : rawTime;
    return Math.max(0, Math.min(duration, base + delta));
  }, [rawTime, duration]);
  const seekBy = useCallback((delta: number) => {
    const base = step(0), target = step(delta);
    seekTo(target);
    if (canSeek && target < base) void rewind?.skip(base - target);
  }, [seekTo, step, canSeek, rewind]);

  const setPaused = useCallback((paused: boolean | null) => {
    command(handle => group ? group.request({ type: (paused ?? !state?.paused) ? 'pause' : 'play' }) : handle.setPaused(paused));
  }, [command, group, state?.paused]);

  useEffect(() => {
    if (!state || group || !network?.bindTransport) return;
    return network.bindTransport(request => {
      if (request.type === 'seek') seekTo(Math.max(0, Math.min(duration, request.position)));
      else if (request.type !== 'stop') setPaused(request.type === 'toggle' ? null : request.type === 'pause');
    });
  }, [network, group, !!state, duration, setPaused, seekTo]);

  // Keep the native subscription in place across clock updates and key-down/key-up pairs.
  const onRemote = useRef<Parameters<typeof useTVEventHandler>[0]>(() => {});
  onRemote.current = event => {
    const key = event.eventType;
    if (!key || key === 'focus' || key === 'blur') return;
    if (/^(?:(?:swipe|long)?(?:up|down|left|right|select))$/i.test(key)) {
      // Keep the focus sink mounted until key-up so the waking press cannot activate the player.
      if (inactive && Number(event.eventKeyAction) !== 0) returnToPlay();
      if (!inactive) wakeOsd();
      return;
    }
    if (Number(event.eventKeyAction) !== 1) return;
    if ((inactive || scrubbing || preferTransport) && ['playPause', 'play', 'pause', 'fastForward', 'rewind'].includes(key)) returnToPlay();
    switch (key) {
      case "playPause": setPaused(null); break;
      case "play": setPaused(false); break;
      case "pause": setPaused(true); break;
      case "fastForward": seekBy(forward); break;
      case "rewind": seekBy(-back); break;
      case "stop": close(); break;
    }
  };
  useTVEventHandler(useCallback<Parameters<typeof useTVEventHandler>[0]>(event => onRemote.current(event), []));

  const playLabel = state?.ended ? 'common:replay' : state && !state.paused ? 'common:pause' : 'common:play';
  const output = typeof surface.current?.setVideoOutputMode === 'function' ? state?.outputMode : undefined;
  const prompt = useSegmentSkip(network?.segments, canSeek && (!group || group.active) ? network?.segments : undefined,
    state && { ...state, seekable: canSeek }, network?.playbackSettings, seekTo);
  function peek(delta: number) {
    wakeOsd();
    setPreviewTime(step(delta));
  }
  const displayTime = state?.ended && duration > 0 ? duration : Math.floor(rawTime);
  const formattedNotice = state?.outputNotice
    ? videoOutputNotice(state.outputNotice)
    : "";

  const quality = (network?.switchStream || renditions) && revision ? {
    ...qualityMenu(network?.switchStream ? network.stream.qualities : [], network?.stream.selectedQualityId ?? '', renditions),
    select(id: string) {
      if (id.startsWith('local:') && renditions) {
        command(() => renditions.select(id.slice('local:'.length)));
      } else if (id.startsWith('source:')) {
        void network?.switchStream?.({ qualityId: id.slice('source:'.length) }, { ...delays }, levelState.current?.controller.saved());
      }
    },
  } : undefined;
  const filterControls = !!state?.trackRevision && !!state.playbackFilters?.length && !network?.stream.protectedContent &&
    plugins.some(p => p.slot === 'playback-filter' && allowed.has(p.id)) &&
    <PlaybackFilters key={pluginKey('playback-filter') + state.trackRevision} revision={state.trackRevision} kinds={state.playbackFilters}
      dispatch={dispatchFilter} interact={wakeOsd} onOpen={setMenuOpen} />;

  if (network?.audioOnly) return <View className={compactAudio ? 'flex-row items-center gap-2' : audioContent ? 'flex-1 gap-2' : 'gap-2'}>
    {Surface && <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} style={styles.audioSurface} />}
    {filterControls}
    {!compactAudio && <PlaybackMenus audioOnly chapterTime={canSeek ? rawTime : undefined} bookChapters={network.chapters} sleep={sleep} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
      seek={seekTo} onOpenChange={setMenuOpen} onInteract={wakeOsd} quality={quality} />}
    {audioContent?.(rawTime, canSeek ? seconds => seekTo(Math.max(0, Math.min(duration, seconds))) : undefined)}
    <View className="flex-row items-center gap-3">
      <Action icon={playLabel === 'common:pause' ? 'pause' : 'play'} label={t(playLabel)} press={() => command(handle => handle.setPaused(null))} />
      {canSeek && !compactAudio && <>
        <Action label={t('player:backThirty')} press={() => seekBy(-30)} />
        <Action label={t('player:forwardThirty')} press={() => seekBy(30)} />
      </>}
      {!compactAudio && <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>}
    </View>
    {error && <Text accessibilityRole="alert" className="text-osd">{error}</Text>}
  </View>;

  return <View className="flex-1 bg-black">
    {Surface ? <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} source={device?.file} style={StyleSheet.absoluteFill} /> : null}
    {comments && state?.trackRevision && !pollError && (maskTarget || !(pendingSeek.current && Date.now() < pendingSeek.current.expiresAt
      && Math.abs(state.time - pendingSeek.current.target) > 1))
      ? <DanmakuOverlay display={comments} state={state} failed={commentFailed} mask={maskTarget} /> : null}
    <TVControlsActive.Provider value={!inactive}>
    {prompt && !menuOpen && <View className="absolute z-10 flex-row items-center gap-3" style={{ bottom: 116 + insets.paddingVertical, end: insets.paddingHorizontal }}>
      <Action primary onFocus={wakeOsd} label={prompt.segment.label || t(skipSegmentLabel[prompt.segment.kind])}
        press={() => { returnToPlay(); prompt.skip(); }} />
      <Action onFocus={wakeOsd} label={t('player:dismissSkip')} press={() => { returnToPlay(); prompt.dismiss(); }} />
    </View>}
    {/* Keep the trigger mounted for focus restoration. Only the native modal should show a focus ring. */}
    <Animated.View pointerEvents={inactive ? 'none' : 'box-none'} importantForAccessibility={inactive ? 'no-hide-descendants' : 'auto'}
      accessibilityElementsHidden={inactive} style={[insets, { flex: 1, justifyContent: "space-between", opacity }]}>
      <TVFocusGuideView autoFocus={!inactive} focusable={!inactive} style={styles.headerRow}>
        {!group && <NavigationAction overlay onFocus={wakeOsd} label={t('player:backToVideos')} press={close} />}
        <Text numberOfLines={episode ? 2 : 1} ellipsizeMode="tail" style={styles.titleText} className="text-osd text-lg px-3 py-1">
          {episode ? episodeHeading(episode).text : item.name}
        </Text>
        {comments && maskRevision && !!eligibleMasks?.length && <ForegroundMask key={pluginKey('video-mask') + maskRevision}
          available={eligibleMasks} scope={commentMedia?.scope ?? 'local'} selected={activePlan} preparing={!!activePlan && activePlan !== readyMask} failed={maskError}
          change={plan => { setReadyMask(undefined); setMaskError(false); setMask(plan ? { revision: maskRevision, plan } : undefined); }}
          interact={wakeOsd} onOpen={setMenuOpen} />}
        {commentMedia && !network?.stream.isLive && <DanmakuControls allowed={allowed} maskUnavailable={!eligibleMasks?.length || maskError} key={pluginKey('danmaku') + commentMedia.scope + '/' + item.uri}
          media={commentMedia} duration={duration} interact={wakeOsd} onOpen={setMenuOpen} show={showComments} rendererError={commentError} />}
        {group && <Action overlay onFocus={wakeOsd} label={t('player:stop')} press={close} />}
      </TVFocusGuideView>
      <TVFocusGuideView autoFocus={!inactive} focusable={!inactive} style={styles.transportGroup}>
        {error ? <View style={styles.errorBanner}>
          <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
        </View> : null}
        {statistics && state?.statistics ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">
          {[state.statistics.output, state.statistics.context, diagnosticValue('decoder', state.statistics.hardwareDecoder), state.statistics.mediaType,
            state.statistics.videoCodec, diagnosticValue('color', state.statistics.transfer), diagnosticValue('color', state.statistics.colorMatrix),
            diagnosticValue('color', state.statistics.colorLevels), diagnosticValue('color', state.statistics.colorPrimaries),
            state.statistics.audioCodec, state.statistics.audioOutput, state.statistics.audioFormat,
            state.statistics.width && state.statistics.height ? metric(state.statistics.width) + ' × ' + metric(state.statistics.height) : undefined,
            state.statistics.sourceFps ? metric(Number(state.statistics.sourceFps.toFixed(3))) + ' fps' : undefined,
            state.statistics.dropped != null ? t('player:droppedFrames') + ' ' + metric(state.statistics.dropped) : undefined].filter(Boolean).join(" · ")}
        </Text> : null}
        {statistics && network && <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">
          {[diagnosticId(network.stream.slotId), diagnosticId(network.stream.mediaSourceId), diagnosticId(network.stream.selectedQualityId), renditions?.current().label,
            ...streamMetrics(triedFallback.current ? serverStreamFallback() : network.stream.streamStripStats, formatLocale)
              .map(([label, value]) => label + ' ' + value)].filter(Boolean).join(" · ")}
        </Text>}
        {statistics && formattedNotice ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">{formattedNotice}</Text> : null}
        {filterControls}
        {!!state?.trackRevision && state.videoShaderAvailable && !network?.stream.protectedContent &&
          <VideoShaders key={pluginKey('video-shader') + state.trackRevision} allowed={allowed} revision={state.trackRevision} tier={state.videoShaderTier ?? 'fast'} scope={network?.stream.slotId}
            interact={wakeOsd} onOpen={setMenuOpen} apply={applyShader} />}
        {/* Up from the transport reaches the track and chapter controls on either video output. */}
        <PlaybackMenus key={'menu/' + item.uri} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
          chapterTime={canSeek ? state?.time : undefined} seek={seekTo} onOpenChange={setMenuOpen} onInteract={wakeOsd}
          levels={levelState.current?.revision === state?.trackRevision ? levelState.current?.controller : undefined}
          temporary={temporary !== undefined} manualSubtitle={rewind?.cancel}
          expectTracks={network?.stream.playMethod === 'DirectPlay' && (network.stream.audioIndices.length > 1 || network.stream.subtitleIndices.length > network.stream.externalSubtitles.length)}
          quality={quality} delays={delays} onAnchor={setOptionsAnchor} enteringFromTimeline={leavingTimeline}
          timeline={canSeek ? timelineAnchor : undefined} onChapters={setLocalChapters}
          bookChapters={network?.chapters} hideChapters={network?.hideChapters}
          libraryAudio={audioControls} external={network?.stream.externalSubtitles}
          stream={network?.stream} subtitleTitles={network?.subtitleTitles}
          attachedSubtitles={externalIds.current} loadExternal={network ? loadExternal : undefined} />
        {duration > 0 && <TVTimeline key={'timeline/' + item.uri} onAnchor={setTimelineAnchor} time={state?.ended ? duration : rawTime} duration={duration} seekable={canSeek}
          back={back} forward={forward} preview={network?.timelinePreview} peek={previewTime}
          chapters={network?.hideChapters ? undefined : network?.chapters?.length ? network.chapters : localChapters}
          up={optionsAnchor} down={transportAnchor} onFocusChange={setScrubbing} seek={seekTo} returnFocus={returnToPlay} />}
        <View className="flex-row gap-3 items-center">
          <Action ref={attachPlay} nextFocusUp={canSeek ? timelineAnchor : optionsAnchor} overlay icon={playLabel === 'common:pause' ? 'pause' : 'play'} label={t(playLabel)} preferred={preferTransport}
            onFocus={() => { playFocused.current = true; setPreferTransport(false); wakeOsd(); }}
            onBlur={() => { playFocused.current = false; }} press={() => setPaused(null)} />
          {canSeek && <>
            <Action overlay focusable={!leavingTimeline} onFocus={() => peek(-back)} onBlur={() => setPreviewTime(undefined)} label={t('player:backSeconds', { value: back })}
              press={() => { peek(-back); seekBy(-back); }} />
            <Action overlay focusable={!leavingTimeline} onFocus={() => peek(forward)} onBlur={() => setPreviewTime(undefined)} label={t('player:forwardSeconds', { value: forward })}
              press={() => { peek(forward); seekBy(forward); }} />
          </>}
          <Action overlay focusable={!leavingTimeline} onFocus={wakeOsd} label={t('common:statistics')} press={() => { wakeOsd(); setStatistics(value => !value); }} />
          <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>
        </View>
        {statistics && output ? <Action overlay onFocus={wakeOsd} label={t('player:outputMode', { mode: t(outputs[output]) })} press={() =>
          command(handle => handle.setVideoOutputMode(output === "auto" ? "gpu" : output === "gpu" ? "direct" : "auto"))} /> : null}
      </TVFocusGuideView>
    </Animated.View>
    </TVControlsActive.Provider>
    {inactive && <Pressable style={StyleSheet.absoluteFill} hasTVPreferredFocus accessible={false} focusable onPress={returnToPlay} />}
  </View>;
}
