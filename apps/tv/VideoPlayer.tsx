import { rewindSubtitles, useRewindTrack } from '@mediamanager/app-state/rewind-subtitles';
import { canSeekMedia, PlayerOsd, TransportButtons, type TransportButton, type TransportState } from '@mediamanager/app-state/player-controls';
import { osdScrims, skipSeconds, skipSteps, skipTarget } from '@mediamanager/host-core/player-osd';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { applySoundCommand, maximumPlaybackRate, playbackLevels, type PlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import type { DeviceTransport, LibraryMovie } from '@mediamanager/app-state/library';
import { protectedStream, startupFallback, type StreamClock, type StreamPlayback, type TrackDelays } from './stream-playback';
import { alignMusicDecoder, musicTrackClock, type MusicOutput } from '@mediamanager/app-state/music-playback';
import { watchStreamLease } from '@mediamanager/app-state/stream-lease';
import { useSegmentSkip, skipSegmentLabel } from '@mediamanager/app-state/timeline';
import { nativePreviews } from '@mediamanager/app-state/native-previews';
import { nativeRenditions, qualityMenu, resumeRendition, retainVideoQuality, selectedRendition,
  separateVideoRenditions, type Renditions } from '@mediamanager/app-state/renditions';
import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import { observeGroupPlayer } from './group-player';
import { collectLeaseState, type LeaseDecoder } from './lease-handover';
import { receiverCommands, receiverDisplayRevision, receiverVideoTracks, seekReceiver, type ReceiverDisplay } from './receiver-transport';
import { confirmedAudio, deviceTrack, receiverTrackOptions, restoreLibraryAudio, sourceTracks, switchReceiverTrack, trackReports } from './source-tracks';
import { manifestSubtitle, resolveManifestSubtitle } from '@mediamanager/app-state/subtitle-layout';
import { confirmedSubtitleChoice } from './subtitle-choice';
import { loadNativeFonts } from '../tauri/playback/subtitle-fonts';
import { toBase64 } from '@exodus/bytes/base64.js';
import { tvPluginHost } from './plugin-native';
import type { ReceiverTracks } from '@mediamanager/app-state/playback-receiver';
import { diagnosticValue, formatMeasurement, formatPlaybackTime, videoOutputNotice } from '@mediamanager/i18n';
import { diagnosticId, episodeHeading, initialVideoTracks, liveMediaMetrics, playbackFailureText, playbackLogo, serverStreamFallback, streamMetrics, useLiveMedia, type TrackLabel } from '@mediamanager/app-state/video';
import { applyDecoderTracks, deviceTrackPreferences } from '@mediamanager/i18n/react';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useTvOverlay } from "./useTvOverlay";
import { Text } from './LocalizedText';
import { Animated, AppState, findNodeHandle, Image, Platform, Pressable, type PressableInstance, StyleSheet, TVFocusGuideView, useTVEventHandler, View, type ViewProps } from "react-native";
import { Action, NavigationAction, TVControlsActive, focusBounds, useFocusTarget } from "./Action";
import { TVTimeline } from "./TVTimeline";
import { nativeCompanionAudio, nativeLibraryAudio, type LibraryAudioBinding } from '../tauri/playback/library-audio';
import { controlSubtitles, PlaybackMenus, type SleepMenu, type LibraryAudioControls, type TrackControls } from "./PlaybackMenus";
import { ForegroundMask } from './ForegroundMask';
import type { TVMaskTarget } from './MaskedCommentWindow';
import type { MaskPlan } from '@mediamanager/host-core/video-mask';
import type { NativeMaskUpdate } from '../tauri/playback/foreground-mask';
import { usePlaybackPlugins } from './playback-plugins';
import { playbackPanelKey } from './playback-policy';
import { PlaybackFilters } from './PlaybackFilters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';
import { VideoShaders } from './VideoShaders';
import { DanmakuControls } from './DanmakuControls';
import { DanmakuOverlay, type CommentDisplay } from './DanmakuOverlay';
import { topScrimPercent } from './danmaku-timeline';
import type { CommentMedia } from './danmaku-media';
import type { ShaderTier } from '@mediamanager/host-core/video-shaders';
import { deviceVideoInput, expiredVideoClock, networkVideoOptions, type CachedMedia, type NetworkSurface } from "./media-files";
import type { SourceChapter, SourceExternalSubtitle, SourceMediaSegment, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import { embeddedSubtitles, samiChoice, samiOwner, subtitleSource, type PlaybackTracks, type SamiChoice, type TrackKind } from '../tauri/playback/tracks';

const outputs = { auto: "common:automatic", gpu: "player:gpu", direct: "player:decoderSurface" } as const;
type OutputMode = keyof typeof outputs;

interface PlaybackHandle extends TrackControls, NetworkSurface {
  selectLibraryVideo(revision: number, url: string): Promise<void>;
  selectRendition(revision: number, id: number): Promise<void>;
  updateForegroundMask(revision: number, update: string): Promise<void>;
  playbackFilter(revision: number, request: string): Promise<string>;
  timelinePreview(revision: number, request: string): Promise<string>;
  setVideoShaders(revision: number, selection: string): Promise<void>;
  loadLibraryAudio(revision: number, url: string): Promise<string>;
  loadRemoteSubtitle(revision: number, source: string, title: string, language: string): Promise<number>;
  playbackLevel(revision: number, key: keyof PlaybackLevels, value: number): Promise<void>;
  playbackState(includeStatistics: boolean): Promise<string>;
  pictureInPicture?(revision: number, exit: boolean, live: boolean, expiresAtMs: number): Promise<void>;
  setPaused(value: boolean | null): Promise<void>;
  setTrackPaused(revision: number, value: boolean | null): Promise<void>;
  seek(seconds: number): Promise<void>;
  seekTrack(revision: number, seconds: number): Promise<boolean>;
  queueMusic(revision: number, url: string, gainDb: number, sourcePluginId: string): Promise<void>;
  setVideoOutputMode(mode: OutputMode): Promise<void>;
}
export interface PlaybackState extends TransportState, StreamClock {
  subtitleCollision?: boolean;
  subtitleRows?: number;
  receiverTracks?: ReceiverTracks;
  videoMaskProviders?: string[];
  playbackFilters?: PlaybackFilterKind[];
  videoShaderAvailable?: boolean;
  pictureInPictureAvailable?: boolean;
  pictureInPictureActive?: boolean;
  videoShaderTier?: ShaderTier;
  error?: string;
  trackRevision?: number;
  musicFrom?: number | null;
  outputMode?: OutputMode;
  outputNotice?: string;
  statistics?: { output?: string; hardwareDecoder?: string; videoCodec?: string; context?: string; mediaType?: string;
    audioCodec?: string; audioOutput?: string; audioFormat?: string;
    colorMatrix?: string; colorLevels?: string; colorPrimaries?: string;
    width?: number; height?: number; sourceFps?: number; dropped?: number; transfer?: string };
}
export interface NetworkPlayback extends StreamPlayback<PlaybackState> {
  reauthorizeOnResume?: boolean;
  subtitleFonts?(): Promise<readonly import('@mediamanager/plugin-sdk').SourceSubtitleFont[]>;
  bindTransport?(receive: (command: DeviceTransport) => void | Promise<void>): () => void;
  comments?: CommentMedia;
  group?: GroupPlayback;
  subtitleLabels?: ReadonlyMap<number, TrackLabel>;
  edition?: import('@mediamanager/plugin-sdk').SourceMediaVersion;
  audioOnly?: boolean;
  audioLevels?: { saved?: PlaybackLevels };
  advance?: MusicOutput['advance'];
  trackDuration?: number;
  gainDb?: number;
  chapters?: readonly SourceChapter[];
  hideChapters?: boolean;
  reposition?(position: number): void;
  segments?: readonly SourceMediaSegment[];
  playbackSettings?: import('@mediamanager/plugin-sdk').SourcePlaybackSettings;
  timelinePreview?: SourceTimelinePreview;
}
export const supportsVideo = requireOptionalNativeModule("TVPlayback") !== null;
interface PictureChange {
  revision: number; active: boolean; closed: boolean; time: number; paused: boolean; ended: boolean;
}
const Surface = supportsVideo ? requireNativeView<ViewProps & { ref?: Ref<PlaybackHandle>; source?: string; onSurfaceAttached(): void;
  onPictureInPictureChange?(event: { nativeEvent: PictureChange }): void }>("TVPlayback") : null;

function foreground() {
  return !AppState.currentState || AppState.currentState === 'active';
}

const shadow = { textShadowColor: 'rgba(0,0,0,0.75)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 4 };
const styles = StyleSheet.create({
  audioSurface: { position: 'absolute', width: 1, height: 1 },
  transportGroup: { ...focusBounds, marginBottom: 0, alignItems: 'flex-start', gap: 8 },
  headerRow: { ...focusBounds, flexDirection: 'row', alignItems: 'center', gap: 12 },
  flexible: { flex: 1, minWidth: 0 },
  timeline: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 12, paddingStart: 8, zIndex: 2 },
  transport: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 12 },
  artwork: { flex: 1, height: 52, minWidth: 0 },
  title: { paddingStart: 8, gap: 3 },
  timelineTitle: { maxWidth: '78%' },
  titleText: { ...shadow, color: '#fff', fontSize: 26, fontWeight: '700' },
  subtitle: { ...shadow, color: '#ffffffcf', fontSize: 18, fontWeight: '600' },
  scrimPill: { backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  errorBanner: { backgroundColor: "rgba(58, 18, 18, 0.92)", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6 },
  errorText: { color: "#ffd2cf" },
  tabularTime: { ...shadow, fontVariant: ['tabular-nums'], fontWeight: '600', color: '#fff', fontSize: 18 },
});

function VideoScrims() {
  return <Svg width="100%" height="100%">
    <Defs>
      {(['top', 'bottom'] as const).map(edge => <LinearGradient key={edge} id={edge}
        x1="0%" x2="0%" y1={edge === 'top' ? '0%' : '100%'} y2={edge === 'top' ? '100%' : '0%'}>
        {osdScrims[edge].map(({ offset, opacity }) => <Stop key={offset} offset={offset} stopColor="#000" stopOpacity={opacity} />)}
      </LinearGradient>)}
    </Defs>
    <Rect width="100%" height={`${topScrimPercent}%`} fill="url(#top)" />
    <Rect width="100%" y="64%" height="36%" fill="url(#bottom)" />
  </Svg>;
}

interface VideoProps {
  offline?: {
    item: import('@mediamanager/app-state/offline-model').DownloadItem;
    observe(state: PlaybackState): void;
  };
  previousInPlaylist?(): void;
  nextInPlaylist?(): void;
  item: CachedMedia; close: () => void; insets: { paddingHorizontal: number; paddingVertical: number };
  movie?: LibraryMovie; seriesLogo?: string;
  network?: NetworkPlayback;
  receiverDialog?: boolean;
  sleep?: SleepMenu;
  compactAudio?: boolean;
  audioContent?: (time: number, seek?: (time: number) => void) => ReactNode;
}

export function VideoPlayer(props: VideoProps) {
  const { network } = props;
  if (!network?.refreshStream || network.stream.expiresAtMs === undefined && !network.stream.accessSignal)
    return <PlayerSurface {...props} key={network?.stream.expiresAtMs} />;
  return <LeasedVideo key={network.stream.id} {...props} network={network} />;
}

interface LeaseSnapshot extends LeaseDecoder {
  state: PlaybackState;
  levels?: LevelController;
  delays: TrackDelays;
  qualityId?: string;
  reportEnd(time: number, paused: boolean, tracks: ReturnType<LeaseDecoder['savedTracks']>): void;
  reportExpiry(): Promise<void>;
}

function LeasedVideo(props: VideoProps & { network: NetworkPlayback }) {
  const [network, setNetwork] = useState<NetworkPlayback | undefined>(props.network);
  const close = useRef(props.close);
  close.current = props.close;
  const snapshot = useRef<LeaseSnapshot | undefined>(undefined);
  const nativeRelease = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!network?.refreshStream) return;
    let active = true, stopping = false, leftScreen = !foreground();
    let released = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (!active) return;
      active = false;
      setNetwork(undefined);
      if (network.failed) network.failed(network.stream.accessSignal?.aborted ? 'forbidden'
        : released && network.reauthorizeOnResume ? 'reauthorize' : 'expired',
        snapshot.current?.delays, snapshot.current?.levels?.saved());
      else close.current();
    };
    const access = network.stream.accessSignal;
    const stop = () => {
      if (!active || stopping) return;
      stopping = true;
      clearTimeout(limit);
      const current = snapshot.current;
      if (!access?.aborted && current && network.stream.expiresAtMs !== undefined && (released || Date.now() >= network.stream.expiresAtMs)) {
        // The native deadline has already closed the decoder, even if React
        // was suspended. Collect its last clock before unmounting the view.
        void current.reportExpiry().then(finish, finish);
      } else finish();
    };
    const lease = watchStreamLease(network.stream, network.refreshStream, next => {
      const current = snapshot.current;
      if (current?.state.ended) return; // The owner has already received EOF.
      // The old lease has closed, but the surface still owns the decoder
      // until the asynchronous track handover finishes.
      access?.addEventListener('abort', stop, { once: true });
      // Keep the old URL's cutoff in force while the native view supplies its track snapshot.
      const deadline = network.stream.expiresAtMs!;
      limit = setTimeout(stop, Math.max(0, deadline - Date.now()));
      void collectLeaseState(() => snapshot.current, () => active && !stopping && !access?.aborted && Date.now() < deadline).then(saved => {
        clearTimeout(limit);
        if (!active || stopping) return;
        const latest = saved?.latest, tracks = saved?.tracks;
        if (saved?.expired) released = true;
        if (access?.aborted || Date.now() >= deadline || released) return stop();
        if (saved?.ended) {
          if (!saved.latest.state.ended) saved.latest.reportEnd(saved.time, saved.paused, saved.tracks);
          return;
        }
        snapshot.current = undefined;
        setNetwork({ ...network, stream: protectedStream(retainVideoQuality(next, latest?.qualityId), network.stream.protectedContent),
          restoreRendition: latest?.state.rendition ?? network.restoreRendition,
          position: next.isLive ? 0 : saved?.time ?? network.position,
          paused: saved?.paused ?? (leftScreen || network.paused), delays: latest?.delays ?? network.delays,
          levels: latest?.levels?.saved() ?? network.levels,
          restoreAudio: tracks?.audio ?? network.restoreAudio, restoreSubtitle: tracks?.subtitle ?? network.restoreSubtitle });
      }, stop);
    }, stop);
    nativeRelease.current = () => {
      if (!active || stopping) return;
      released = true;
      lease.close();
      stop();
    };
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') lease.check();
      else leftScreen = true;
    });
    return () => {
      active = false; nativeRelease.current = undefined;
      clearTimeout(limit); access?.removeEventListener('abort', stop); subscription.remove(); lease.close();
    };
  }, [network]);
  if (!network || network.stream.accessSignal?.aborted) return null;
  return <PlayerSurface {...props} key={network.stream.expiresAtMs} network={network}
    item={{ ...props.item, uri: network.stream.url }} snapshot={snapshot} nativeRelease={nativeRelease} />;
}

function PlayerSurface({ item, movie, seriesLogo, close, previousInPlaylist, nextInPlaylist, insets, sleep, network, receiverDialog, offline, compactAudio, audioContent, snapshot, nativeRelease }: VideoProps & {
  snapshot?: { current: LeaseSnapshot | undefined };
  nativeRelease?: { current: (() => void) | undefined };
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const metric = (value: number) => formatMeasurement(value, formatLocale);
  const surface = useRef<PlaybackHandle>(null);
  const device = useMemo(() => network ? undefined : deviceVideoInput(item), [network, item.uri, item.name]);
  const [surfaceAttached, setSurfaceAttached] = useState(false);
  const onSurfaceAttached = useCallback(() => setSurfaceAttached(true), []);
  const [state, setState] = useState<PlaybackState & { musicStreamId?: string }>();
  const [picturePending, setPicturePending] = useState(false);
  const pictureAction = useRef(false);
  const pictureReport = useRef<{ state: PlaybackState; tracks: Parameters<NetworkPlayback['observe']>[1] } | undefined>(undefined);
  const reportedTracks = useRef<ReturnType<typeof trackReports> | undefined>(undefined);
  useEffect(() => () => network?.pictureActive?.(false), [network]);
  const [adaptiveRenditions, setRenditions] = useState<Renditions>();
  const activeManifest = useRef<Renditions | undefined>(undefined);
  const playbackClock = useRef<PlaybackState | undefined>(undefined);
  const offlineStart = useRef(offline?.item.position ?? 0);
  const offlineObserver = useRef(offline?.observe);
  offlineObserver.current = offline?.observe;
  const refreshClock = useRef<(() => void) | undefined>(undefined);
  const [pollError, setPollError] = useState("");
  const liveDeadline = useRef(0);
  const [commandError, setCommandError] = useState("");
  const [statistics, setStatistics] = useState(false);
  const liveInput = useLiveMedia(statistics && network?.stream.isLive ? network.stream.id : undefined, network?.liveMedia);
  const [menuOpen, setMenuOpen] = useState(false);
  const [comments, setComments] = useState<CommentDisplay>();
  const [mask, setMask] = useState<{ revision: number; permission: number; plan: MaskPlan }>();
  const [readyMask, setReadyMask] = useState<MaskPlan>();
  const [maskError, setMaskError] = useState(false);
  const maskQueue = useRef(Promise.resolve());
  const maskRevision = state?.trackRevision;
  const { allowed, plugins } = usePlaybackPlugins();
  const eligibleMasks = network?.stream.protectedContent ? undefined : state?.videoMaskProviders?.filter(id => allowed.has(id));
  const pluginKey = (slot: Parameters<typeof playbackPanelKey>[1]) => playbackPanelKey(plugins, slot);
  const activePlan = mask && mask.revision === maskRevision && eligibleMasks?.includes(mask.plan.pluginId)
    && plugins.some(plugin => plugin.id === mask.plan.pluginId && plugin.enabled && plugin.revision === mask.permission)
    ? mask.plan : undefined;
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
  // Keep Play as the single downward exit from the seek bar on tvOS.
  const leavingTimeline = Platform.OS === 'ios' && scrubbing;
  const [localChapters, setLocalChapters] = useState<readonly SourceChapter[]>();
  const [statsAnchor, attachStats] = useFocusTarget();
  const playButton = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const playFocused = useRef(false);
  const [timelineAnchor, setTimelineAnchor] = useState<number>();
  const [transportAnchor, setTransportAnchor] = useState<number>();
  const attachPlay = useCallback((button: PressableInstance | null) => {
    playButton.current = button;
    setTransportAnchor(button ? findNodeHandle(button) ?? undefined : undefined);
  }, []);
  const pendingSeek = useRef<ReturnType<typeof skipTarget> | null>(null);
  const remoteOpen = useRef<Promise<void> | null>(null);
  const triedFallback = useRef(false);
  const externalIds = useRef(new Map<number, number>());
  const trackRevision = useRef(0);
  const interruptions = useRef(0);
  const manualTracks = useRef<Partial<Record<TrackKind, number>>>({});
  const delays = useRef<TrackDelays>({ audio: 0, subtitle: 0, ...network?.delays }).current;
  const saveSubtitles = useCallback((primary: number | undefined, confirmed: boolean) => {
    if (!network?.saveSubtitlePair) return;
    const choice = confirmedSubtitleChoice(delays, primary, confirmed);
    if (choice !== undefined) void network.saveSubtitlePair(choice).catch(() => setCommandError(t('library:trackError')));
  }, [network, delays, t]);
  const startFonts = useRef<((list: PlaybackTracks) => void) | undefined>(undefined);
  const rememberTrack = useCallback((list: PlaybackTracks, kind: TrackKind, confirmedSecondary?: boolean) => {
    if (list.revision !== trackRevision.current) return;
    const choice = network ? sourceTracks(list, network.stream, externalIds.current)[kind] : deviceTrack(list, kind);
    const selected = kind === 'subtitle' && rewindRef.current ? rewindRef.current.persistent(choice.selected) : choice.selected;
    if (reportedTracks.current?.revision === list.revision) reportedTracks.current.confirm(kind, selected);
    if (selected === undefined) delete manualTracks.current[kind];
    else manualTracks.current[kind] = selected;
    if (kind === 'subtitle') {
      startFonts.current?.(list);
      const current = list.tracks.find(track => track.kind === 'subtitle' && track.selected);
      const second = list.tracks.find(track => track.kind === 'subtitle' && track.selectedSecondary);
      delays.samiPrimary = samiChoice(list, externalIds.current, current?.id);
      delays.samiSecondary = samiChoice(list, externalIds.current, second?.id);
      const embedded = embeddedSubtitles(list, externalIds.current);
      delays.manifestPrimary = network && selected === undefined ? manifestSubtitle(network.stream, embedded, current?.id) : undefined;
      delays.manifestSecondary = network && choice.secondary === undefined ? manifestSubtitle(network.stream, embedded, second?.id) : undefined;
      delays.secondaryIndex = choice.secondary;
      delays.subtitle = list.subtitleDelayMs ?? 0;
      delays.secondary = list.secondarySubtitleDelayMs ?? 0;
      delays.layout = list.subtitleLayout;
      if (confirmedSecondary !== undefined) saveSubtitles(selected, confirmedSecondary);
      else if (selected !== delays.confirmedPrimary) delete delays.confirmedPrimary;
    }
  }, [network, delays, saveSubtitles]);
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
  const receiverDisplay = useRef<ReceiverDisplay | undefined>(undefined);
  const receiverTracks = useRef<ReturnType<typeof receiverVideoTracks> | undefined>(undefined);
  const [remoteTracks, setRemoteTracks] = useState<PlaybackTracks>();
  const levelState = useRef<{ revision: number; controller: LevelController; scope?: NetworkPlayback['audioLevels'] } | undefined>(undefined);
  const audioLevels = network?.audioLevels;
  const levels = levelState.current?.revision === state?.trackRevision && levelState.current?.scope === audioLevels &&
    (!network?.audioOnly || state?.musicStreamId === network.stream.id) ? levelState.current?.controller : undefined;
  useLayoutEffect(() => {
    if (!audioLevels || !levels) return;
    // Capture a change before a quality switch, skip or decoder failure can
    // unmount us. The same subscription rolls back a rejected native write.
    const remember = () => {
      if (levelState.current?.controller !== levels) return;
      const { rate, volume, muted } = levels.saved();
      if (rate === undefined && volume === undefined && muted === undefined) return;
      audioLevels.saved = { rate: rate ?? audioLevels.saved?.rate, volume: volume ?? audioLevels.saved?.volume,
        muted: muted ?? audioLevels.saved?.muted };
    };
    remember();
    return levels.subscribe(remember);
  }, [levels, audioLevels]);
  const nativeAudio = useMemo(() => {
    const s = network?.stream;
    if (s?.playMethod !== 'DirectPlay' || s.isLive || s.protectedContent) return;
    const bind = async ({ revision, url }: LibraryAudioBinding) => {
      if (!surface.current) throw new Error(t('player:stateUnavailable'));
      return surface.current.loadLibraryAudio(revision, url);
    };
    if (s.decoderTracks?.audioFiles.length) return nativeCompanionAudio(s.decoderTracks.audioFiles, bind);
    if (s.externalAudio?.length) return nativeLibraryAudio(s.externalAudio, s.audioIndices, s.audioTracks, bind);
  }, [network, t]);
  const audioControls = useMemo<LibraryAudioControls | undefined>(() => {
    if (!network || !(nativeAudio || network.switchStream && (network.stream.serverAudioSelection ||
      network.stream.playMethod !== 'DirectPlay' && network.stream.audioTracks.length > 1))) return;
    return {
      rows: list => nativeAudio?.rows(list) ?? network.stream.audioTracks,
      selected: list => nativeAudio ? nativeAudio.selected(list) : network.stream.audioIndex,
      async select(index, list) {
        if (!nativeAudio) {
          if (network.stream.audioIndex !== index) await network.switchStream?.({ audioIndex: index }, { ...delays }, levelState.current?.controller.saved());
          return;
        }
        const handle = surface.current, turn = interruptions.current;
        const id = await nativeAudio.resolve(index, list);
        const current = () => handle === surface.current && turn === interruptions.current && trackRevision.current === list.revision;
        if (!handle || !current()) throw new Error(t('player:stateUnavailable'));
        await handle.selectPlaybackTrack(list.revision, false, id);
        await confirmedAudio(list.revision, current, async () => JSON.parse(await handle.playbackTracks()),
          next => next.tracks.some(track => track.kind === 'audio' && track.id === id && track.selected)
            && nativeAudio.selected(next) === index);
        if (current()) {
          desiredAudio.current = index;
          if (reportedTracks.current?.revision === list.revision) reportedTracks.current.confirm('audio', index);
        }
      },
    };
  }, [network, nativeAudio, t, delays]);
  const group = network?.group;
  const groupPlayer = useMemo(() => group && observeGroupPlayer(group), [group]);
  useEffect(() => () => groupPlayer?.close(), [groupPlayer]);

  const loadExternal = useCallback(async (revision: number, subtitle: SourceExternalSubtitle, secondary = false, channel?: SamiChoice) => {
    const handle = surface.current;
    if (!handle) throw new Error(t('player:stateUnavailable'));
    const attached = externalIds.current;
    const known = attached.get(subtitle.index);
    if (known !== undefined && !channel) {
      if (secondary) await controlSubtitles(handle, revision, { action: 'select', id: known });
      else await handle.selectPlaybackTrack(revision, true, known);
      return known;
    }
    const source = subtitleSource(subtitle, channel?.channel), title = subtitle.title ?? '', language = subtitle.language ?? '';
    const id = secondary ? await controlSubtitles(handle, revision, { action: 'load', source, title, language })
      : await handle.loadRemoteSubtitle(revision, source, title, language);
    if (id <= 0) throw new Error(t('library:trackError'));
    if (channel) {
      const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
      if (list.revision !== revision || attached !== externalIds.current) throw new Error(t('player:stateUnavailable'));
      attached.set(subtitle.index, samiOwner(list, id, channel));
    } else attached.set(subtitle.index, id);
    return id;
  }, [t]);

  const revision = state?.trackRevision;
  const fontList = network?.subtitleFonts, fontStream = network?.stream;
  useEffect(() => {
    const handle = surface.current;
    if (!fontList || !fontStream || !revision || !handle || fontStream.isLive || fontStream.protectedContent) return;
    const controller = new AbortController();
    const signal = fontStream.accessSignal ? AbortSignal.any([controller.signal, fontStream.accessSignal]) : controller.signal;
    let started = false;
    const start = (list: PlaybackTracks) => {
      if (started || signal.aborted || handle !== surface.current || list.revision !== revision
          || !list.tracks.some(track => track.kind === 'subtitle' && (track.selected || track.selectedSecondary))) return;
      started = true;
      void loadNativeFonts(signal, {
        list: fontList, encode: toBase64,
        originalFile: fontStream.playMethod === 'DirectPlay' && !fontStream.separateVideo && !fontStream.isHls && !fontStream.matroskaWindows,
        read: (url, owner) => tvPluginHost.fetch(url, { signal: owner, credentials: 'omit', redirect: 'error', cache: 'no-store' }),
        send: command => controlSubtitles(handle, revision, command),
      });
    };
    startFonts.current = start;
    void handle.playbackTracks().then(result => start(JSON.parse(result))).catch(() => {});
    return () => { startFonts.current = undefined; controller.abort(); };
  }, [fontList, fontStream, revision]);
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
        selectable: index => index !== subtitle.secondary && (subtitle.id(index) !== undefined || !!sidecar(index)),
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
    const initial = network && !network.audioOnly ? initialVideoTracks(network.stream,
      { audio: network.restoreAudio, subtitle: network.restoreSubtitle }) : undefined;
    const restoring = !!network?.levels || !!normalize || alignAudio || !!split || !!nativeAudio || !!delays.audio || !!delays.subtitle
      || initial?.audio !== undefined || initial?.subtitle !== undefined || delays.secondaryIndex !== undefined
      || !!delays.samiPrimary || !!delays.samiSecondary || !!delays.manifestPrimary || !!delays.manifestSecondary;
    async function restoreSecondary(handle: PlaybackHandle, revision: number, current: () => boolean) {
      const channel = delays.samiSecondary;
      const index = channel?.index ?? delays.secondaryIndex;
      if (!current() || index === undefined && !delays.manifestSecondary) return;
      try {
        const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
        if (!current() || list.revision !== revision) return;
        const mapped = network ? sourceTracks(list, network.stream, externalIds.current).subtitle : deviceTrack(list, 'subtitle');
        if (network && delays.manifestSecondary) {
          const candidates = embeddedSubtitles(list, externalIds.current);
          const id = resolveManifestSubtitle(network.stream, candidates, delays.manifestSecondary);
          if (id === undefined || candidates.some(track => track.id === id && track.selected)) {
            await controlSubtitles(handle, revision, { action: 'select', id: 0 });
            throw Error('Missing secondary subtitle rendition');
          }
          if (!candidates.some(track => track.id === id && track.selectedSecondary))
            await controlSubtitles(handle, revision, { action: 'select', id });
        } else if (index !== undefined && (channel || mapped.secondary !== index)) {
          if (!channel && index !== -1 && index === mapped.selected) throw Error('A subtitle track may only occupy one slot');
          const external = network?.stream.externalSubtitles.find(track => track.index === index);
          const id = mapped.id(index);
          if (external) await loadExternal(revision, external, true, channel);
          else if (!channel && id !== undefined) await controlSubtitles(handle, revision, { action: 'select', id });
          else throw Error('Missing subtitle stream');
        }
        if (current()) await controlSubtitles(handle, revision, { action: 'delay', milliseconds: delays.secondary ?? 0 });
        if (current() && delays.layout) await controlSubtitles(handle, revision, { action: 'layout', layout: delays.layout });
      } catch {
        if (current()) setCommandError(t('library:trackError'));
      }
    }
    const sourceOptions = networkVideoOptions(network?.stream, network?.localRecovery, network?.reauthorizeOnResume);
    let reading = false, refreshPending = false;
    // A command can finish while a previous decoder snapshot is still in flight.
    // Read again after it settles without running track restoration twice.
    function refresh() {
      if (!active || !foreground()) return;
      clearTimeout(timer);
      if (reading) refreshPending = true;
      else void read();
    }
    async function read() {
      reading = true;
      let delay = 300;
      // The app can leave and return while a track, level or stream is
      // loading. A result from before suspension cannot resume the decoder.
      const turn = interruptions.current;
      const current = () => active && interruptions.current === turn && foreground();
      const openPaused = !!turn || !!group || restoring || !!network?.paused;
      try {
        const handle = surface.current;
        if (handle && current()) {
          if (network) {
            if (network.stream.isLive && !liveDeadline.current) liveDeadline.current = Date.now() + 30000;
            remoteOpen.current ??= handle.openNetwork(network.stream.url, item.name, network.position, openPaused,
              !!network.stream.protectedContent, sourceOptions);
            await remoteOpen.current;
          } else if (device?.open) {
            remoteOpen.current ??= device.open(handle);
            await remoteOpen.current;
          }
          if (!current()) return;
          let clock: PlaybackState = JSON.parse(await handle.playbackState(statistics));
          if (!current()) return;
          if (clock.error === 'expired') {
            if (nativeRelease?.current) return nativeRelease.current();
            throw Error('expired');
          }
          if (offlineStart.current > 0 && clock.trackRevision && !clock.error && !clock.ended &&
            clock.seekable && clock.duration > 0) {
            const target = offlineStart.current;
            if (target < clock.duration && !(await handle.seekTrack(clock.trackRevision, target))) return;
            offlineStart.current = 0;
            // The state read before the seek must never overwrite saved progress.
            delay = 100;
            return;
          }
          if (offlineStart.current && (clock.ended || (clock.trackRevision && !clock.buffering &&
            clock.time >= offlineStart.current))) offlineStart.current = 0;
          if (network && alignAudio && !trackRevision.current && clock.trackRevision) {
            const revision = clock.trackRevision;
            clock = await alignMusicDecoder(network.position, clock, () => current() && handle === surface.current,
              async seconds => {
                if (!(await handle.seekTrack(revision, seconds))) throw Error('Playback changed');
              }, async () => JSON.parse(await handle.playbackState(statistics)));
          }
          if (!current()) return;
          if (normalize && clock.trackRevision && clock.trackRevision !== trackRevision.current && clock.musicFrom !== trackRevision.current) {
            await handle.queueMusic(clock.trackRevision, '', normalize, '');
            if (!current()) return;
          }
          if (network?.advance?.(clock, (revision, url, gainDb, _track, sourcePluginId) =>
            handle.queueMusic(revision, url, gainDb, sourcePluginId ?? ''))) {
            delay = 100;
            return;
          }
          if (clock.trackRevision && clock.levels && typeof handle.playbackLevel === 'function') {
            const revision = clock.trackRevision;
            const next = { ...clock.levels, rate: group || network?.stream.isLive ? undefined : clock.levels.rate };
            if (levelState.current?.revision === revision && levelState.current.scope === audioLevels) {
              levelState.current.controller.refresh(next);
            } else {
              const prior = levelState.current;
              // A gapless handover can cross from music to a book. Reset the
              // listening speed without forcing a muted decoder to full volume.
              const restore = prior && prior.scope === audioLevels ? prior.controller.saved() : network?.levels ??
                (prior && audioLevels ? { rate: 1 } : undefined);
              const controller = playbackLevels(next, maximumPlaybackRate, async (key, value) => {
                if (surface.current !== handle) throw new Error(t('player:stateUnavailable'));
                await handle.playbackLevel(revision, key, value);
              });
              levelState.current = { revision, controller, scope: audioLevels };
              if (restore) {
                await controller.update(restore);
                if (!current()) return;
              }
            }
          }
          const value = network?.audioOnly ? musicTrackClock(clock, network.stream, network.trackDuration ?? 0) : clock;
          if (current() && !network && value.trackRevision && value.trackRevision !== trackRevision.current) {
            const preferences = deviceTrackPreferences();
            const manual = manualTracks.current;
            if (preferences?.preferAudio || preferences?.preferSubtitles || manual.audio !== undefined || manual.subtitle !== undefined) {
              const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
              if (!current() || list.revision !== value.trackRevision) return;
              await applyDecoderTracks(list.tracks, async (kind, id) => {
                if (current() && manual[kind] === undefined) await handle.selectPlaybackTrack(list.revision, kind === 'subtitle', id);
              }, 0);
              for (const kind of ['audio', 'subtitle'] as const) {
                const index = manual[kind];
                if (index === undefined) continue;
                const track = deviceTrack(list, kind);
                const id = track.id(index);
                if (current() && id !== undefined && track.selected !== index)
                  await handle.selectPlaybackTrack(list.revision, kind === 'subtitle', id);
              }
            }
            if (!current()) return;
            if (delays.audio) await handle.trackDelay(value.trackRevision, false, delays.audio);
            if (current() && delays.subtitle) await handle.trackDelay(value.trackRevision, true, delays.subtitle);
            await restoreSecondary(handle, value.trackRevision, current);
            if (!current()) return;
            trackRevision.current = value.trackRevision;
          }
          if (current()) {
            playbackClock.current = value;
            // End the old decoder's input before any asynchronous track restoration.
            if (value.trackRevision !== trackRevision.current || value.ended || value.error || value.pictureInPictureActive)
              receiverTracks.current?.();
            // Reopening the decoder temporarily clears the duration of the same cached file.
            // Keep its seek controls mounted so the remote retains its focused button.
            const musicStreamId = network?.audioOnly ? network.stream.id : undefined;
            const publish = (next: PlaybackState) => setState(previous => next.duration === 0 && !next.error && previous && previous.duration > 0
              && previous.musicStreamId === musicStreamId
              ? { ...next, musicStreamId, duration: previous.duration, seekable: previous.seekable }
              : { ...next, musicStreamId });
            // Menus read the decoder on revision changes. Publish the new
            // revision only after restoring the selected source tracks.
            if (!network || !value.trackRevision || value.trackRevision === trackRevision.current || value.error) publish(value);
            if (value.error) throw new Error(value.error);
            if (value.trackRevision && !offlineStart.current) offlineObserver.current?.(value);
            if (!value.trackRevision || value.trackRevision !== trackRevision.current) groupPlayer?.close();
            if (network?.stream.isLive && !value.trackRevision && Date.now() >= liveDeadline.current) throw new Error('playback');
            if (network && (value.trackRevision || network.audioOnly && value.ended)) {
              let observed = value;
              if (value.trackRevision && value.trackRevision !== trackRevision.current) {
                const first = !trackRevision.current;
                externalIds.current = new Map();
                if (split?.controls) {
                  const video = network.stream.separateVideo!.find(v => v.qualityId === split.controls!.selected())!;
                  await handle.selectLibraryVideo(value.trackRevision, video.url);
                  if (!current()) return;
                }
                const audio = manualTracks.current.audio ?? initial?.audio;
                const subtitle = delays.samiPrimary?.index ?? manualTracks.current.subtitle ?? initial?.subtitle;
                if (!network.audioOnly && (nativeAudio || audio !== undefined || subtitle !== undefined || delays.manifestPrimary || network.bindTransport)) {
                  const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
                  if (!current()) return;
                  if (list.revision !== value.trackRevision) throw new Error(t('player:stateUnavailable'));
                  const mapped = sourceTracks(list, network.stream, externalIds.current);
                  if (network.bindTransport && !group) {
                    const tracks = receiverTrackOptions(list, network.stream, externalIds.current, audioControls);
                    const revision = list.revision;
                    receiverTracks.current = receiverVideoTracks(tracks, revision, () => {
                      const clock = playbackClock.current;
                      return handle === surface.current && foreground() && trackRevision.current === revision
                        && clock?.trackRevision === revision && !clock.error && !clock.ended && !clock.pictureInPictureActive
                        && !network.stream.accessSignal?.aborted ? receiverDisplay.current : undefined;
                    });
                  }
                  if (delays.manifestPrimary) {
                    const candidates = embeddedSubtitles(list, externalIds.current);
                    const id = resolveManifestSubtitle(network.stream, candidates, delays.manifestPrimary);
                    try {
                      if (id === undefined || !candidates.some(track => track.id === id && track.selected))
                        await handle.selectPlaybackTrack(list.revision, true, id ?? 0);
                      if (id === undefined && current()) setCommandError(t('library:trackError'));
                    } catch {
                      if (!current()) return;
                      setCommandError(t('library:trackError'));
                    }
                  } else if (subtitle !== undefined && mapped.subtitle.selected !== subtitle) {
                    const external = network.stream.externalSubtitles.find(track => track.index === subtitle);
                    const id = mapped.subtitle.id(subtitle);
                    try {
                      if (external) await loadExternal(list.revision, external, false, delays.samiPrimary);
                      else if (delays.samiPrimary) throw Error('Missing SAMI document');
                      else if (id !== undefined) await handle.selectPlaybackTrack(list.revision, true, id);
                    } catch {
                      if (!current()) return;
                      setCommandError(t('library:trackError'));
                    }
                  }
                }
                if (!network.audioOnly) await restoreSecondary(handle, value.trackRevision, current);
                // Both subtitle slots can restart the paused output. Resolve
                // the audio against the resulting list, including sidecars.
                const index = nativeAudio ? desiredAudio.current : audio;
                if (!network.audioOnly && current() && index !== undefined && network.stream.playMethod === 'DirectPlay'
                    && !network.stream.separateVideo) {
                  const revision = value.trackRevision;
                  const map = (list: PlaybackTracks) => sourceTracks(list, network.stream, externalIds.current).audio;
                  const read = async () => JSON.parse(await handle.playbackTracks()) as PlaybackTracks;
                  const select = (id: number) => handle.selectPlaybackTrack(revision, false, id);
                  if (nativeAudio) await restoreLibraryAudio(index, revision, nativeAudio, current, read, select);
                  else {
                    const list = await read();
                    if (!current()) return;
                    if (list.revision !== revision) throw new Error(t('player:stateUnavailable'));
                    const mapped = map(list), id = mapped.id(index);
                    if (id !== undefined && mapped.selected !== index) {
                      await select(id);
                      await confirmedAudio(revision, current, read, next => map(next).selected === index);
                    }
                  }
                }
                if (current() && delays.audio) await handle.trackDelay(value.trackRevision, false, delays.audio);
                if (current() && delays.subtitle) await handle.trackDelay(value.trackRevision, true, delays.subtitle);
                if (current() && first && !turn && restoring && !network.paused && !group) {
                  await handle.setPaused(false);
                  observed = { ...value, paused: false };
                }
                if (!current()) return;
                // Restoring tracks can restart the output. SyncPlay must wait
                // for this decoder's cache and clock before announcing Ready.
                if (groupPlayer) {
                  observed = JSON.parse(await handle.playbackState(false));
                  if (!current()) return;
                  if (observed.error) throw Error(observed.error);
                  if (observed.trackRevision !== value.trackRevision) return;
                  playbackClock.current = observed;
                }
                trackRevision.current = value.trackRevision;
                publish(observed);
              }
              groupPlayer?.observe(handle, observed);
              if (!reportedTracks.current || reportedTracks.current.revision !== observed.trackRevision)
                reportedTracks.current = trackReports(observed.trackRevision);
              const reports = reportedTracks.current, attached = externalIds.current;
              const readTracks = () => reports.read(
                () => handle === surface.current && reportedTracks.current === reports && attached === externalIds.current
                  && playbackClock.current?.trackRevision === reports.revision && !playbackClock.current?.error
                  && !network.stream.accessSignal?.aborted,
                async () => JSON.parse(await handle.playbackTracks()),
                list => {
                  const mapped = sourceTracks(list, network.stream, attached);
                  return { audio: nativeAudio ? nativeAudio.selected(list) : network.stream.playMethod === 'DirectPlay' && !network.stream.separateVideo
                    ? mapped.audio.selected : network.stream.audioIndex,
                    subtitle: rewindRef.current ? rewindRef.current.persistent(mapped.subtitle.selected) : mapped.subtitle.selected };
                });
              const rendition = selectedRendition(activeManifest.current);
              const output = { ...observed, rendition, receiverTracks: !observed.ended && network.bindTransport && !network.audioOnly
                ? receiverTracks.current?.() : undefined, levels: levelState.current?.revision === observed.trackRevision
                ? levelState.current?.controller.saved() : undefined };
              const readClock = async () => {
                const value: PlaybackState = JSON.parse(await handle.playbackState(false));
                return network.audioOnly ? musicTrackClock(value, network.stream, network.trackDuration ?? 0) : value;
              };
              if (snapshot) snapshot.current = { state: { ...observed, rendition }, tracks: readTracks, delays,
                levels: levelState.current?.controller, qualityId: split?.controls?.selected(),
                interrupted: () => !foreground() || turn !== interruptions.current,
                clock: readClock,
                get trackChanges() { return reports.changes; },
                savedTracks() {
                  const previous = reports.selected;
                  return { audio: nativeAudio ? desiredAudio.current : manualTracks.current.audio ?? previous?.audio,
                    subtitle: manualTracks.current.subtitle ?? previous?.subtitle };
                },
                reportEnd(time, paused, tracks) {
                  if (handle !== surface.current || trackRevision.current !== observed.trackRevision) return;
                  const ended = { ...output, time, timeAvailable: true, buffering: false, paused, ended: true, receiverTracks: undefined };
                  groupPlayer?.observe(handle, ended);
                  network.observe(ended, async () => tracks);
                },
                async reportExpiry() {
                  const final = expiredVideoClock(output, await readClock());
                  if (!final || handle !== surface.current || network.stream.accessSignal?.aborted
                    || final.trackRevision !== trackRevision.current) return;
                  const cached = reports.selected;
                  network.observe({ ...final, timeAvailable: true, buffering: false }, async () => {
                    if (!cached) throw Error('Playback changed');
                    return cached;
                  });
                } };
              pictureReport.current = { state: output, tracks: readTracks };
              network.observe(output, readTracks);
            }
          }
        }
      } catch (reason) {
        if (!current()) return;
        const handle = surface.current;
        const expired = network?.stream.expiresAtMs !== undefined && Date.now() >= network.stream.expiresAtMs;
        if (expired && snapshot) return; // The lease owns the single stop and final report.
        const fallback = network && startupFallback(network.stream, reason, !!group, network.growingRecording);
        if (!expired && handle && !nativeAudio && network && fallback && !triedFallback.current && !trackRevision.current) {
          triedFallback.current = true;
          remoteOpen.current = handle.openNetwork(fallback, item.name, network.position, openPaused,
            !!network.stream.protectedContent, sourceOptions);
          void remoteOpen.current.catch(() => undefined);
        } else {
          setPollError(playbackFailureText(reason, !!network));
          network?.failed?.(reason, { ...delays }, levelState.current?.controller.saved());
        }
      } finally {
        reading = false;
        if (active && foreground()) timer = setTimeout(read, refreshPending ? 0 : delay);
        refreshPending = false;
      }
    }
    refreshClock.current = refresh;
    void read();
    return () => { active = false; clearTimeout(timer); refreshClock.current = undefined; };
  }, [surfaceAttached, item.uri, item.name, network, device, statistics, t, group, groupPlayer, nativeAudio, audioControls, audioLevels, loadExternal, split, delays]);

  // Direct streams can have extensionless URLs. Inspect the active decoder's
  // manifest instead of opening a second network request to guess its type.
  const manifestSource = !!device?.open || network?.stream.isHls || network?.stream.extension === 'mpd';
  useEffect(() => {
    const saved = selectedRendition(activeManifest.current) ?? network?.restoreRendition;
    activeManifest.current = undefined;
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
      const match = resumeRendition(adaptive.controls, saved, network?.stream.preferredTier);
      if (match) await adaptive.controls.select(match.id).catch(() => {});
      if (life.signal.aborted) return;
      activeManifest.current = adaptive.controls;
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
  }, [manifestSource, revision, network?.stream.isLive, network?.stream.preferredTier, network?.restoreRendition, item.uri, device, t]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", nextState => {
      if (nextState === 'active') { refreshClock.current?.(); return; }
      interruptions.current++;
      receiverTracks.current?.();
      pendingSeek.current = null;
      // tvOS pauses Metal in willResignActive, but its AVKit picture can
      // continue to own the same playback session outside the application.
      if (Platform.OS !== 'ios') void surface.current?.setPaused(true).catch(() => {});
    });
    return () => subscription.remove();
  }, []);

  const error = commandError || pollError;
  const displayRevision = receiverDisplayRevision(state, !!network?.bindTransport && !group, !!network?.audioOnly,
    !!error || scrubbing || menuOpen || picturePending || !!receiverDialog);
  const { opacity, wake, keepVisible: keepOsd, inactive, hide, hidden } = useTvOverlay(!network?.audioOnly && state && !state.paused && !state.ended &&
    !state.buffering && !error && !statistics && !scrubbing && !menuOpen ? item.uri : undefined,
    state?.buffering ? undefined : displayRevision);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [transportHeight, setTransportHeight] = useState(0);
  const commentInsets = useMemo(() => inactive ? undefined : {
    top: insets.paddingVertical + headerHeight, bottom: insets.paddingVertical + transportHeight,
  }, [inactive, insets.paddingVertical, headerHeight, transportHeight]);
  const returnToPlay = useCallback(() => {
    wake();
    if (playFocused.current && !inactive) return;
    if (!network?.audioOnly) setPreferTransport(true);
    requestAnimationFrame(() => playButton.current?.requestTVFocus?.());
  }, [wake, inactive, network?.audioOnly]);

  useLayoutEffect(() => {
    receiverDisplay.current = displayRevision ? {
      revision: displayRevision, inactive, show: returnToPlay,
      hide: hide && (() => { setStatistics(false); hide(); }),
      statistics: () => setStatistics(value => !value),
    } : undefined;
    // Withdraw display input while a modal or a timeline preview owns focus.
    // Audio/subtitle commands still belong to the same playing edition.
    receiverTracks.current?.();
    return () => { receiverDisplay.current = undefined; };
  }, [displayRevision, inactive, returnToPlay, hide]);
  useLayoutEffect(() => {
    if (network?.bindTransport && !network.audioOnly) refreshClock.current?.();
  }, [network, displayRevision, hide]);

  // The receiver replaces its whole panel for each queue occurrence. Without
  // a focused child Android drops the next media key. A local mini player,
  // on the other hand, must leave focus in the user's current library view.
  const focusTransport = !network?.audioOnly || !!network.bindTransport;
  useEffect(() => {
    if (inactive || !preferTransport || !focusTransport || !transportAnchor) return;
    const frame = requestAnimationFrame(() => playButton.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [inactive, preferTransport, focusTransport, transportAnchor]);

  const command = useCallback((run: (handle: PlaybackHandle) => Promise<void>) => {
    wake();
    const handle = surface.current;
    if (!handle || !foreground()) return;
    const turn = interruptions.current;
    void run(handle)
      .then(() => {
        if (handle !== surface.current || turn !== interruptions.current) return;
        setCommandError(""); setPollError("");
        refreshClock.current?.();
      })
      .catch(reason => {
        if (handle === surface.current && turn === interruptions.current) setCommandError(playbackFailureText(reason, !!network));
      });
  }, [t, wake]);

  function pictureChanged({ nativeEvent: event }: { nativeEvent: PictureChange }) {
    if (event.revision !== trackRevision.current || network?.stream.accessSignal?.aborted) return;
    network?.pictureActive?.(event.active);
    if (!event.closed && foreground()) {
      if (!event.active) refreshClock.current?.();
      return;
    }
    // AppState suspends the normal polling loop. Continue reporting on the
    // original stream, including the final position after AVKit dismisses it.
    const report = pictureReport.current;
    if (network && report?.state.trackRevision === event.revision) {
      const { state, tracks } = report;
      const output = { ...state, time: event.time, timeAvailable: true, buffering: false, receiverTracks: undefined,
        paused: event.paused, ended: event.closed && event.ended && !network.stream.isLive,
        pictureClosed: event.closed, pictureInPictureActive: event.active };
      if (snapshot?.current) snapshot.current.state = output;
      const reports = reportedTracks.current;
      const cached = reports?.revision === event.revision ? reports.selected : undefined;
      network.observe(output, event.closed && cached ? async () => cached : tracks);
    }
    if (offline && !offlineStart.current && playbackClock.current?.trackRevision === event.revision) {
      // AVKit reports its own confirmed time after foreground polling stops.
      // The last Metal snapshot may still have been waiting for a seek.
      offlineObserver.current?.({ ...playbackClock.current, time: event.time, timeAvailable: true, buffering: false,
        paused: event.paused, ended: event.ended });
    }
    if (event.closed) close();
  }

  function togglePicture() {
    if (!revision || pictureAction.current) return;
    const exit = !!state?.pictureInPictureActive, turn = interruptions.current;
    command(async handle => {
      if (!handle.pictureInPicture) return;
      pictureAction.current = true;
      setPicturePending(true);
      try {
        const report = pictureReport.current;
        if (!exit && report?.state.trackRevision === revision) await report.tracks();
        if (handle === surface.current && foreground() && turn === interruptions.current && trackRevision.current === revision) {
          await handle.pictureInPicture(revision, exit, !!network?.stream.isLive, network?.stream.expiresAtMs ?? 0);
          if (handle === surface.current && trackRevision.current === revision) network?.pictureActive?.(!exit);
        }
      } finally {
        pictureAction.current = false;
        setPicturePending(false);
      }
    });
  }

  // Gapless playback adopts the next stream on the same surface. Do not send
  // a seek using the previous song's clock while the new decoder is opening.
  const live = network?.stream.isLive || network?.growingRecording;
  const canSeek = !!state && !live && (!network?.audioOnly || state.musicStreamId === network.stream.id)
    && canSeekMedia(network?.reposition ? { ...state, seekable: true } : state);
  const openPreview = useCallback((revision: number) => nativePreviews({
    revision, read: async (id, request) => surface.current?.timelinePreview(id, request) ?? 'empty',
  }), []);
  const dispatchFilter = useCallback(async (revision: number, request: string) => {
    if (!surface.current) throw new Error('Playback surface unavailable');
    return surface.current.playbackFilter(revision, request);
  }, []);
  const applyShader = useCallback(async (revision: number, selection: string) => {
    if (!surface.current) throw new Error('Video shader surface unavailable');
    await surface.current.setVideoShaders(revision, selection);
  }, []);
  const rawTime = state && Number.isFinite(state.time) && state.time > 0 ? state.time : 0;
  // A sliding HLS window can report a finite duration even after a live
  // surface is restored. It is not a timeline for the channel or writer.
  const duration = !live && state && Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const videoSettings = network?.playbackSettings ?? offline?.item.playbackSettings;
  const { back, forward } = network?.audioOnly ? { back: 30, forward: 30 } : skipSteps(videoSettings);
  const seekTo = useCallback((seconds: number, skip?: ReturnType<typeof skipTarget>) => {
    if (!canSeek || !foreground()) return;
    const revision = network?.audioOnly ? state?.trackRevision : undefined;
    if (network?.audioOnly && (!revision || revision !== trackRevision.current)) return;
    const target = skip ?? skipTarget(null, rawTime, duration, seconds - rawTime, Date.now());
    pendingSeek.current = target;
    if (network?.reposition) return network.reposition(seconds);
    command(async handle => {
      const done = network?.beginSeek?.();
      try {
        if (group) await group.request({ type: 'seek', position: seconds });
        else if (revision) {
          if (!(await handle.seekTrack(revision, seconds)) && pendingSeek.current === target) pendingSeek.current = null;
        } else await handle.seek(seconds);
      }
      finally { done?.(); }
    });
  }, [command, group, network, canSeek, rawTime, duration, state?.trackRevision]);
  const step = useCallback((delta: number) => skipTarget(pendingSeek.current, rawTime, duration, delta, Date.now()), [rawTime, duration]);
  const seekBy = useCallback((delta: number) => {
    const next = step(delta);
    const { base, target } = next;
    if (target === base) return;
    seekTo(target, next);
    if (canSeek && target < base) void rewind?.skip(base - target);
  }, [seekTo, step, canSeek, rewind]);

  const setPaused = useCallback((paused: boolean | null) => {
    command(handle => group ? group.request({ type: (paused ?? !state?.paused) ? 'pause' : 'play' }) : handle.setPaused(paused));
  }, [command, group, state?.paused]);

  // Keep the receiver registered for the decoder's lifetime. A clock tick
  // changes seek callbacks but must never withdraw volume or mute support.
  const receive = useRef<Parameters<NonNullable<NetworkPlayback['bindTransport']>>[0] | undefined>(undefined);
  useLayoutEffect(() => {
    if (!state || group || !network?.bindTransport) return;
    receive.current = async request => {
      const handle = surface.current, revision = state.trackRevision, turn = interruptions.current;
      const active = () => handle === surface.current && trackRevision.current === revision && turn === interruptions.current
        && foreground() && !network.stream.accessSignal?.aborted;
      if (!handle || !revision || !active()) throw Error('unavailable');
      if (request.type === 'seek' || request.type === 'seek-relative' || request.type === 'rewind' || request.type === 'fast-forward') {
        if (network.stream.isLive) throw Error('unavailable');
        wake();
        await seekReceiver(request, {
          revision, back, forward, pending: pendingSeek, active,
          async clock() {
            const value: PlaybackState = JSON.parse(await handle.playbackState(false));
            return network.audioOnly ? musicTrackClock(value, network.stream, network.trackDuration ?? 0) : value;
          },
          seek: (id, seconds) => handle.seekTrack(id, seconds),
          reposition: network.reposition, beginSeek: network.beginSeek,
          rewound(seconds) { void rewindRef.current?.skip(seconds); },
        });
      } else if (request.type === 'toggle' || request.type === 'pause' || request.type === 'resume') {
        wake();
        await handle.setTrackPaused(revision, request.type === 'toggle' ? null : request.type === 'pause');
      } else if (request.type === 'audio-track' || request.type === 'subtitle-track') {
        const selected = await switchReceiverTrack(request, {
          stream: network.stream, external: externalIds.current, revision, audio: audioControls,
          active,
          read: async () => JSON.parse(await handle.playbackTracks()) as PlaybackTracks,
          replacesStream: !!audioControls && !nativeAudio,
          attach: track => loadExternal(revision, track), manualSubtitle: () => rewindRef.current?.cancel(),
          select: (subtitle, id) => handle.selectPlaybackTrack(revision, subtitle, id),
        });
        if (selected && active()) {
          const kind = request.type === 'subtitle-track' ? 'subtitle' : 'audio';
          if (kind === 'subtitle') rememberTrack(selected, kind);
          else if (!nativeAudio) {
            manualTracks.current.audio = request.index;
            if (reportedTracks.current?.revision === revision) reportedTracks.current.confirm(kind, request.index);
          }
          setRemoteTracks(selected);
        }
      }
      else if (request.type !== 'stop' && request.type !== 'next' && request.type !== 'previous' &&
          request.type !== 'repeat' && request.type !== 'shuffle') {
        const current = levelState.current;
        if (!current || current.revision !== state.trackRevision) throw Error('unavailable');
        await applySoundCommand(current.controller, request);
      }
      if (active()) refreshClock.current?.();
    };
    return () => { receive.current = undefined; };
  });
  // An opening clock has no decoder yet. Retiring a provisional transport
  // after the first real observation would withdraw newly advertised controls.
  const bindTransport = !group && state?.trackRevision && (!network?.audioOnly || state.musicStreamId === network.stream.id)
    ? network?.bindTransport : undefined;
  useLayoutEffect(() => {
    if (bindTransport) return receiverCommands<DeviceTransport>(bindTransport, request => receive.current?.(request));
  }, [bindTransport, state?.trackRevision]);

  // Keep the native subscription in place across clock updates and key-down/key-up pairs.
  const onRemote = useRef<Parameters<typeof useTVEventHandler>[0]>(() => {});
  onRemote.current = event => {
    const key = event.eventType;
    if (!key || key === 'focus' || key === 'blur') return;
    if (/^(?:(?:swipe|long)?(?:up|down|left|right|select))$/i.test(key)) {
      // Keep the focus sink mounted until key-up so the waking press cannot activate the player.
      if (inactive && Number(event.eventKeyAction) !== 0) returnToPlay();
      if (!inactive) wake();
      return;
    }
    if (Number(event.eventKeyAction) !== 1) return;
    if (key === 'next' || key === 'previous' || key === 'info') {
      if (menuOpen || !state?.trackRevision || !foreground()) return;
      if (key === 'info') {
        if (!network?.audioOnly) {
          returnToPlay();
          setStatistics(visible => !visible);
        }
        return;
      }
      if (group || network?.audioOnly && state.musicStreamId !== network.stream.id) return;
      const step = key === 'previous' ? previousInPlaylist : nextInPlaylist;
      step?.();
      return;
    }
    if (!menuOpen && ['playPause', 'play', 'pause', 'fastForward', 'rewind'].includes(key)) {
      // If the overlay is hidden or the timeline owns focus, return to the
      // transport. Playing from a visible menu button keeps that selection.
      const pausing = key === 'pause' || (key === 'playPause' && !state?.paused);
      if (scrubbing || !network?.audioOnly && (inactive || preferTransport || pausing)) returnToPlay();
      else wake();
    }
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

  const output = typeof surface.current?.setVideoOutputMode === 'function' ? state?.outputMode : undefined;
  const audio = !!network?.audioOnly;
  const segments = audio ? (state?.musicStreamId === network.stream.id ? network.stream.segments : undefined) : network?.segments ?? offline?.item.segments;
  const prompt = useSegmentSkip(audio ? network.stream.id : segments,
    canSeek && (!group || group.active) ? segments : undefined,
    state && { ...state, seekable: canSeek }, audio ? network.stream.segmentSettings : videoSettings, seekTo);
  function peek(delta: number) {
    keepOsd();
    setPreviewTime(step(delta).target);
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
      dispatch={dispatchFilter} interact={keepOsd} onOpen={setMenuOpen} />;

  const skipButtons = prompt && !menuOpen && <>
    <Action primary onFocus={keepOsd} label={prompt.segment.label || t(skipSegmentLabel[prompt.segment.kind])}
      press={() => { returnToPlay(); prompt.skip(); }} />
    <NavigationAction overlay icon="close" onFocus={keepOsd} label={t('player:dismissSkip')} press={() => { returnToPlay(); prompt.dismiss(); }} />
  </>;
  const transport = {
    t, back, forward,
    next: audio ? undefined : nextInPlaylist, nextLabel: nextInPlaylist && !audio ? t('library:nextPlaylistVideo') : undefined,
    state: { time: rawTime, duration, paused: state?.paused ?? true, ended: !!state?.ended, seekable: canSeek && !(audio && compactAudio) },
    skip(delta: number) { if (!audio) peek(delta); seekBy(delta); },
    toggle: () => setPaused(null),
  };
  const timeline = canSeek && !compactAudio ? timelineAnchor : undefined;
  const renderButton = (button: TransportButton) => {
    const props = { iconOnly: true, overlay: true, label: button.label, press: button.press, nextFocusUp: timeline };
    if (button.kind === 'skip') return <Action {...props} icon={{ skip: button.seconds }} focusable={!leavingTimeline}
      onFocus={audio ? undefined : () => peek(button.seconds)} onBlur={() => setPreviewTime(undefined)} />;
    if (button.kind !== 'toggle') return <Action {...props} icon={button.icon} />;
    if (!focusTransport) return <Action {...props} icon={button.icon} ref={attachPlay} />;
    return <Action {...props} icon={button.icon} ref={attachPlay}
      preferred={preferTransport} onFocus={() => { playFocused.current = true; setPreferTransport(false); keepOsd(); }}
      onBlur={() => { playFocused.current = false; }} />;
  };
  if (network?.audioOnly) return <View className={compactAudio ? 'flex-row items-center gap-2' : audioContent ? 'flex-1 gap-2' : 'gap-2'}>
    {Surface && <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} style={styles.audioSurface} />}
    {audioContent?.(rawTime, canSeek ? seconds => seekTo(Math.max(0, Math.min(duration, seconds))) : undefined)}
    {skipButtons && <View className="flex-row items-center gap-2">{skipButtons}</View>}
    {!compactAudio && <View style={styles.timeline}>
      {canSeek && <TVTimeline key={network.stream.id} audioOnly time={state?.ended ? duration : rawTime} duration={duration} seekable
        chapters={network.chapters?.length ? network.chapters : localChapters} back={skipSeconds} forward={skipSeconds}
        onAnchor={setTimelineAnchor} down={transportAnchor} onFocusChange={setScrubbing} seek={seekTo} returnFocus={returnToPlay} />}
      <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>
    </View>}
    <View className="flex-row items-center gap-3">
      <TransportButtons {...transport}>{renderButton}</TransportButtons>
      {!compactAudio && <View style={styles.flexible} />}
      <TVControlsActive.Provider value={!leavingTimeline}>
        {!compactAudio && <PlaybackMenus audioOnly levels={levels} chapterTime={canSeek ? rawTime : undefined} bookChapters={network.chapters}
          onChapters={setLocalChapters} timeline={timeline} sleep={sleep} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
          seek={seekTo} onOpenChange={setMenuOpen} onInteract={keepOsd} quality={quality} />}
        {filterControls}
      </TVControlsActive.Provider>
    </View>
    {error && <Text accessibilityRole="alert" className="text-osd">{error}</Text>}
  </View>;

  const heading = movie?.type === 'episode' ? episodeHeading(movie) : undefined;
  const logo = movie && playbackLogo(movie, seriesLogo);
  return <View className="flex-1 bg-black">
    {Surface ? <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} source={device?.file} style={StyleSheet.absoluteFill}
      onPictureInPictureChange={Platform.OS === 'ios' ? pictureChanged : undefined} /> : null}
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity }]}>
      {!menuOpen && <VideoScrims />}
    </Animated.View>
    {comments && state?.trackRevision && !pollError && (maskTarget || !(pendingSeek.current && Date.now() < pendingSeek.current.expires
      && Math.abs(state.time - pendingSeek.current.target) > 1))
      ? <DanmakuOverlay display={comments} state={state} failed={commentFailed} mask={maskTarget} controls={commentInsets} /> : null}
    <TVControlsActive.Provider value={!inactive}>
    {!hidden && skipButtons && <View className="absolute z-10 flex-row items-center gap-3" style={{ bottom: 116 + insets.paddingVertical, end: insets.paddingHorizontal }}>
      {skipButtons}
    </View>}
    {/* Keep the native parent of the dialog and its trigger stable. Fabric can
        otherwise flatten this wrapper when opacity returns to one. */}
    <View collapsable={false} pointerEvents="box-none" style={{ flex: 1, opacity: menuOpen ? 0 : 1 }}>
    <Animated.View pointerEvents={inactive ? 'none' : 'box-none'} importantForAccessibility={inactive ? 'no-hide-descendants' : 'auto'}
      accessibilityElementsHidden={inactive} style={[insets, { flex: 1, justifyContent: "space-between", opacity }]}>
      <PlaybackMenus key={'menu/' + item.uri} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
        chapterTime={canSeek ? state?.time : undefined} seek={seekTo} onOpenChange={setMenuOpen} onInteract={keepOsd}
        levels={levels}
        temporary={temporary !== undefined} manualSubtitle={rewind?.cancel} onSelection={rememberTrack} remoteTracks={remoteTracks}
        onSubtitleTiming={revision => {
          if (revision === trackRevision.current) saveSubtitles(delays.confirmedPrimary, false);
        }}
        expectTracks={network?.stream.playMethod === 'DirectPlay' && (network.stream.audioIndices.length > 1 || network.stream.subtitleIndices.length > network.stream.externalSubtitles.length)}
        quality={quality} delays={delays} collision={state?.subtitleCollision}
        timeline={timeline} onChapters={setLocalChapters}
        bookChapters={network?.chapters ?? offline?.item.chapters} hideChapters={network?.hideChapters ?? offline?.item.spoilerHidden}
        libraryAudio={audioControls} external={network?.stream.externalSubtitles}
        stream={network?.stream} edition={network?.edition} subtitleLabels={network?.subtitleLabels}
        attachedSubtitles={externalIds.current} loadExternal={network ? loadExternal : undefined}>
        {actions => <PlayerOsd {...transport}
          pip={Platform.OS === 'ios' && !group && !network?.stream.protectedContent && !!revision && state?.pictureInPictureAvailable
            && typeof surface.current?.pictureInPicture === 'function' && <Action overlay iconOnly icon="pip" toggle
              checked={!!state.pictureInPictureActive} primary={!!state.pictureInPictureActive} pending={picturePending}
              focusable={!leavingTimeline} nextFocusUp={timeline} onFocus={keepOsd} label={t('player:pictureInPicture')} press={togglePicture} />}
          header={{
            bar: content => <TVFocusGuideView autoFocus={!inactive} focusable={!inactive} style={styles.headerRow}
              onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}>{content}</TVFocusGuideView>,
            navigation: !group && <NavigationAction overlay onFocus={keepOsd} label={t('player:backToVideos')} press={close} />,
            artwork: logo ? {
              src: logo,
              render: (uri, onError) => <View style={styles.artwork}><Image source={{ uri }} accessible={false}
                onError={onError} resizeMode="contain" style={{ width: 184, height: 76 }} /></View>,
            } : undefined,
            identity: (content, position) => <View style={[styles.title, position === 'header' ? styles.flexible : styles.timelineTitle,
              position === 'timeline' && (scrubbing || previewTime !== undefined) && { opacity: 0 }]}>{content}</View>,
            title: <Text numberOfLines={1} style={styles.titleText}>{heading?.heading ?? item.name}</Text>,
            subtitle: !!heading?.subtitle && <Text numberOfLines={1} style={styles.subtitle}>{heading.subtitle}</Text>,
          }}
          layout="wide"
          actions={{
            ...actions,
            mask: comments && !!maskRevision && !!eligibleMasks?.length && <ForegroundMask key={pluginKey('video-mask') + maskRevision} comments={comments}
                available={eligibleMasks} scope={commentMedia?.scope ?? 'local'} selected={activePlan} preparing={!!activePlan && activePlan !== readyMask} failed={maskError}
                change={plan => {
                  const permission = plugins.find(plugin => plugin.id === plan?.pluginId)?.revision;
                  setReadyMask(undefined); setMaskError(false);
                  setMask(plan && permission !== undefined ? { revision: maskRevision, permission, plan } : undefined);
                }}
                interact={keepOsd} onOpen={setMenuOpen} />,
            comments: commentMedia && !network?.stream.isLive && <DanmakuControls allowed={allowed} maskUnavailable={!eligibleMasks?.length || maskError} key={pluginKey('danmaku') + commentMedia.scope + '/' + item.uri}
                media={commentMedia} duration={duration} interact={keepOsd} onOpen={setMenuOpen} show={showComments} rendererError={commentError} />,
            stop: group && <Action overlay iconOnly icon="stop" onFocus={keepOsd} label={t('player:stop')} press={close} />,
            filters: filterControls,
            effects: !!state?.trackRevision && state.videoShaderAvailable && !network?.stream.protectedContent &&
              <VideoShaders key={pluginKey('video-shader') + state.trackRevision} allowed={allowed} revision={state.trackRevision} tier={state.videoShaderTier ?? 'fast'} scope={network?.stream.slotId}
                interact={keepOsd} onOpen={setMenuOpen} apply={applyShader} />,
          }}
          controls={content => <TVFocusGuideView autoFocus={!inactive} focusable={!inactive} style={styles.transportGroup}
            onLayout={event => setTransportHeight(event.nativeEvent.layout.height)}>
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
                ...liveMediaMetrics(liveInput, formatLocale).map(([label, value]) => label + ' ' + value),
                ...streamMetrics(triedFallback.current ? serverStreamFallback() : network.stream.streamStripStats, formatLocale)
                  .map(([label, value]) => label + ' ' + value)].filter(Boolean).join(" · ")}
            </Text>}
            {statistics && formattedNotice ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">{formattedNotice}</Text> : null}
            {content}
            {statistics && output ? <Action overlay nextFocusUp={statsAnchor} onFocus={keepOsd} label={t('player:outputMode', { mode: t(outputs[output]) })} press={() =>
              command(handle => handle.setVideoOutputMode(output === "auto" ? "gpu" : output === "gpu" ? "direct" : "auto"))} /> : null}
          </TVFocusGuideView>}
          row={(kind, content) => <View style={styles[kind]}>{content}</View>}
          clock={<Text style={styles.tabularTime}>{formatPlaybackTime(displayTime)}{scrubbing && duration > 0 ? ' / ' + formatPlaybackTime(duration) : ''}</Text>}
          timeline={duration > 0 && <TVTimeline key={'timeline/' + item.uri} onAnchor={setTimelineAnchor}
            time={state?.ended ? duration : rawTime} duration={duration} seekable={canSeek}
            back={back} forward={forward} preview={network?.stream.protectedContent || network?.hideChapters ? undefined : network?.timelinePreview}
            peek={previewTime} nativePreview={canSeek && !state?.pictureInPictureActive && !network?.hideChapters && !network?.stream.protectedContent
              && !network?.stream.isLive && state?.trackRevision ? { revision: state.trackRevision, open: openPreview } : undefined}
            chapters={network?.hideChapters ? undefined : network?.chapters?.length ? network.chapters : localChapters}
            down={transportAnchor} onFocusChange={setScrubbing} seek={seekTo} returnFocus={returnToPlay} />}
          levels={<Action overlay iconOnly icon="info" ref={attachStats} nextFocusUp={timeline} primary={statistics}
            focusable={!leavingTimeline} onFocus={keepOsd} label={t('common:statistics')}
            press={() => { keepOsd(); setStatistics(value => !value); }} />}
          spacer={<View style={styles.flexible} />}
          menus={content => <TVControlsActive.Provider value={!inactive && !leavingTimeline}>
            {content}
          </TVControlsActive.Provider>}>
          {renderButton}
        </PlayerOsd>}
      </PlaybackMenus>
    </Animated.View>
    </View>
    </TVControlsActive.Provider>
    {inactive && <Pressable style={StyleSheet.absoluteFill} hasTVPreferredFocus accessible={false} focusable onPress={returnToPlay} />}
  </View>;
}
