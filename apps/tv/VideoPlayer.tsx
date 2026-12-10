import { activeMediaSegment, skipSegmentLabel, timelineFrame } from '@mediamanager/app-state/timeline';
import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import { observeGroupPlayer } from './group-player';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { AppState, Image, StyleSheet, Text, TVFocusGuideView, useTVEventHandler, View, type ViewProps } from "react-native";
import { Action } from "./Action";
import { PlaybackMenus, type TrackControls } from "./PlaybackMenus";
import { DanmakuControls } from './DanmakuControls';
import { DanmakuOverlay, type CommentDisplay } from './DanmakuOverlay';
import type { CommentMedia } from './danmaku-media';
import type { CachedMedia } from "./media-files";
import type { SourceExternalSubtitle, SourceMediaSegment, SourcePreparedStream, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import type { PlaybackTracks } from '../tauri/playback/tracks';

const outputs = { auto: "common:automatic", gpu: "player:gpu", direct: "player:decoderSurface" } as const;
type OutputMode = keyof typeof outputs;
const OSD_IDLE_HIDE_MS = 10_000;
const SEEK_ACCUMULATION_WINDOW_MS = 1000;

interface PlaybackHandle extends TrackControls {
  openNetwork(url: string, title: string, position: number, paused: boolean, protectedContent: boolean): Promise<void>;
  loadRemoteSubtitle(revision: number, url: string, title: string, language: string): Promise<number>;
  playbackState(includeStatistics: boolean): Promise<string>;
  setPaused(value: boolean | null): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVideoOutputMode(mode: OutputMode): Promise<void>;
}
export interface PlaybackState {
  buffering?: boolean;
  error?: string;
  trackRevision?: number;
  time: number;
  duration: number;
  seekable?: boolean;
  paused: boolean;
  ended: boolean;
  outputMode?: OutputMode;
  outputNotice?: string;
  statistics?: { output?: string; hardwareDecoder?: string; videoCodec?: string };
}
export interface NetworkPlayback {
  comments?: CommentMedia;
  group?: GroupPlayback;
  failed?(): void;
  stream: SourcePreparedStream;
  position: number;
  audioOnly?: boolean;
  segments?: readonly SourceMediaSegment[];
  timelinePreview?: SourceTimelinePreview;
  observe(state: PlaybackState, tracks: () => Promise<{ audio?: number; subtitle?: number }>): void;
}
export const supportsVideo = requireOptionalNativeModule("TVPlayback") !== null;
const Surface = supportsVideo ? requireNativeView<ViewProps & { ref?: Ref<PlaybackHandle>; source?: string; onSurfaceAttached(): void }>("TVPlayback") : null;

const styles = StyleSheet.create({
  audioSurface: { position: 'absolute', width: 1, height: 1 },
  osdHidden: { opacity: 0 },
  transportGroup: { alignItems: "flex-start", gap: 8 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16 },
  titleText: { flex: 1, flexShrink: 1, backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  scrimPill: { backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  errorBanner: { backgroundColor: "rgba(58, 18, 18, 0.92)", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6 },
  errorText: { color: "#ffd2cf" },
  progressTrack: { width: "100%", height: 4, borderRadius: 2, backgroundColor: "rgba(255, 255, 255, 0.28)", overflow: "hidden" },
  progressFill: { height: "100%", backgroundColor: "#ffffff" },
  tabularTime: { fontVariant: ["tabular-nums"], backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
});

export function VideoPlayer({ item, close, insets, network, compactAudio, audioContent }: {
  item: CachedMedia; close: () => void; insets: { paddingHorizontal: number; paddingVertical: number };
  network?: NetworkPlayback;
  compactAudio?: boolean;
  audioContent?: (time: number, seek?: (time: number) => void) => ReactNode;
}) {
  const t = useMessages();
  const surface = useRef<PlaybackHandle>(null);
  const [surfaceAttached, setSurfaceAttached] = useState(false);
  const onSurfaceAttached = useCallback(() => setSurfaceAttached(true), []);
  const [state, setState] = useState<PlaybackState>();
  const [pollError, setPollError] = useState("");
  const liveDeadline = useRef(0);
  const [commandError, setCommandError] = useState("");
  const [statistics, setStatistics] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [comments, setComments] = useState<CommentDisplay>();
  const [commentError, setCommentError] = useState(false);
  const showComments = useCallback((display: CommentDisplay | undefined) => {
    setCommentError(false); setComments(display);
  }, []);
  const commentFailed = useCallback(() => { setCommentError(true); setComments(undefined); }, []);
  const commentMedia = useMemo<CommentMedia | undefined>(() => network ? network.comments : {
    scope: 'local', localUri: item.uri, fingerprint: { title: item.name.replace(/\.[^.]+$/, ''), fileName: item.name },
  }, [network, item.uri, item.name]);
  const [preferTransport, setPreferTransport] = useState(true);
  const [osdVisible, setOsdVisible] = useState(true);
  const [interactionTick, setInteractionTick] = useState(0);
  const [previewTime, setPreviewTime] = useState<number>();
  const [unavailableSheet, setUnavailableSheet] = useState<string>();
  const pendingSeek = useRef<{ target: number; expiresAt: number } | null>(null);
  const remoteOpen = useRef<Promise<void> | null>(null);
  const triedFallback = useRef(false);
  const externalIds = useRef(new Map<number, number>());
  const trackRevision = useRef(0);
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

  const wakeOsd = useCallback(() => {
    setOsdVisible(true);
    setInteractionTick(tick => tick + 1);
  }, []);

  useEffect(() => {
    // Fabric can assign the React tag before Expo can resolve it to a native view.
    if (!surfaceAttached) return;
    pendingSeek.current = null;
    setPollError("");
    setCommandError("");
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const handle = surface.current;
        if (handle) {
          if (network) {
            if (network.stream.isLive && !liveDeadline.current) liveDeadline.current = Date.now() + 30000;
            remoteOpen.current ??= handle.openNetwork(network.stream.url, item.name, network.position, !!group, !!network.stream.protectedContent);
            await remoteOpen.current;
          }
          const value: PlaybackState = JSON.parse(await handle.playbackState(statistics));
          if (active) {
            // Reopening the decoder temporarily clears the duration of the same cached file.
            // Keep its seek controls mounted so the remote retains its focused button.
            setState(previous => value.duration === 0 && !value.error && previous && previous.duration > 0
              ? { ...value, duration: previous.duration, seekable: previous.seekable }
              : value);
            if (value.error) throw new Error(value.error);
            groupPlayer?.observe(handle, value);
            if (network?.stream.isLive && !value.trackRevision && Date.now() >= liveDeadline.current) throw new Error('playback');
            if (network && (value.trackRevision || network.audioOnly && value.ended)) {
              if (value.trackRevision && value.trackRevision !== trackRevision.current) {
                trackRevision.current = value.trackRevision;
                externalIds.current.clear();
              }
              network.observe(value, async () => {
                const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
                const selected = (kind: 'audio' | 'subtitle', indices: readonly number[]) => {
                  const attached = new Set(externalIds.current.values());
                  const available = list.tracks.filter(track => track.kind === kind && (kind === 'audio' || !attached.has(track.id)));
                  const ordinal = available.findIndex(track => track.selected);
                  const track = available[ordinal];
                  if (track?.sourceIndex !== undefined && indices.includes(track.sourceIndex)) return track.sourceIndex;
                  return ordinal >= 0 && available.length === indices.length ? indices[ordinal] : undefined;
                };
                const subtitle = list.tracks.find(track => track.kind === 'subtitle' && track.selected);
                const remote = Array.from(externalIds.current).find(([, id]) => id === subtitle?.id);
                return { audio: network.stream.playMethod === 'DirectPlay' ? selected('audio', network.stream.audioIndices) : network.stream.audioIndex,
                  subtitle: remote?.[0] ?? (subtitle ? selected('subtitle', network.stream.subtitleIndices) : -1) };
              });
            }
          }
        }
      } catch (reason) {
        const handle = surface.current;
        if (active && handle && network?.stream.fallbackUrl && !triedFallback.current && !trackRevision.current) {
          triedFallback.current = true;
          remoteOpen.current = handle.openNetwork(network.stream.fallbackUrl, item.name, network.position, !!group, !!network.stream.protectedContent);
          void remoteOpen.current.catch(() => undefined);
        } else if (active) {
          setPollError(reason instanceof Error && reason.message ? reason.message : t('player:stateUnavailable'));
          network?.failed?.();
        }
      }
      if (active) timer = setTimeout(read, 300);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [surfaceAttached, item.uri, item.name, network, statistics, t, group, groupPlayer]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", nextState => {
      if (nextState !== "active" && surface.current) {
        void surface.current.setPaused(true).catch(() => {});
      }
    });
    return () => subscription.remove();
  }, []);

  const error = commandError || pollError;
  const shouldAutoHide = Boolean(!network?.audioOnly && osdVisible && state && !state.paused && !state.ended && !error && !statistics && !menuOpen && state.time >= 1);
  useEffect(() => {
    if (!shouldAutoHide) {
      setOsdVisible(true);
      return;
    }
    const timer = setTimeout(() => setOsdVisible(false), OSD_IDLE_HIDE_MS);
    return () => clearTimeout(timer);
  }, [shouldAutoHide, interactionTick]);

  const command = useCallback((run: (handle: PlaybackHandle) => Promise<void>) => {
    wakeOsd();
    const handle = surface.current;
    if (!handle) return;
    void run(handle)
      .then(() => { setCommandError(""); setPollError(""); })
      .catch(reason => setCommandError(reason instanceof Error && reason.message ? reason.message : t('player:playbackFailed')));
  }, [t, wakeOsd]);

  const canSeek = Boolean(!network?.stream.isLive && state && state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0);
  const seekBy = useCallback((delta: number) => {
    if (!canSeek || !state) return;
    const now = Date.now();
    const base = pendingSeek.current && now < pendingSeek.current.expiresAt ? pendingSeek.current.target : state.time;
    const target = Math.min(state.duration, Math.max(0, base + delta));
    pendingSeek.current = { target, expiresAt: now + SEEK_ACCUMULATION_WINDOW_MS };
    command(handle => group ? group.request({ type: 'seek', position: target }) : handle.seek(target));
  }, [canSeek, command, state, group]);

  const seekTo = useCallback((seconds: number) => {
    pendingSeek.current = { target: seconds, expiresAt: Date.now() + SEEK_ACCUMULATION_WINDOW_MS };
    command(handle => group ? group.request({ type: 'seek', position: seconds }) : handle.seek(seconds));
  }, [command, group]);

  const setPaused = useCallback((paused: boolean | null) => {
    command(handle => group ? group.request({ type: (paused ?? !state?.paused) ? 'pause' : 'play' }) : handle.setPaused(paused));
  }, [command, group, state?.paused]);

  useTVEventHandler(useCallback<Parameters<typeof useTVEventHandler>[0]>(event => {
    wakeOsd();
    if (Number(event.eventKeyAction) !== 1) return;
    switch (event.eventType) {
      case "playPause": setPaused(null); break;
      case "play": setPaused(false); break;
      case "pause": setPaused(true); break;
      case "fastForward": seekBy(30); break;
      case "rewind": seekBy(-30); break;
      case "stop": close(); break;
    }
  }, [close, setPaused, seekBy, wakeOsd]));

  const playLabel = state?.ended ? 'common:replay' : state && !state.paused ? 'common:pause' : 'common:play';
  const output = state?.outputMode;
  const duration = state && Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const rawTime = state && Number.isFinite(state.time) && state.time > 0 ? state.time : 0;
  const segment = canSeek && !state?.ended ? activeMediaSegment(network?.segments, rawTime, duration) : undefined;
  const preview = osdVisible && previewTime !== undefined ? timelineFrame(network?.timelinePreview, previewTime) : undefined;
  const previewWidth = 160;
  const previewHeight = preview ? previewWidth / preview.aspectRatio : 90;
  function peek(delta: number) {
    wakeOsd();
    const pending = pendingSeek.current;
    const from = pending && Date.now() < pending.expiresAt ? pending.target : rawTime;
    setPreviewTime(Math.max(0, Math.min(duration, from + delta)));
  }
  const displayTime = state?.ended && duration > 0 ? duration : Math.floor(rawTime);
  const progressPercent = osdVisible && duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;
  const formattedNotice = state?.outputNotice
    ? (state.outputNotice.startsWith("Direct playback failed") ? t('player:directOutputFallback') : state.outputNotice)
    : "";

  if (network?.audioOnly) return <View className={audioContent ? 'flex-1 gap-2' : 'gap-2'}>
    {audioContent?.(rawTime, canSeek ? seconds => seekTo(Math.max(0, Math.min(duration, seconds))) : undefined)}
    {Surface && <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} style={styles.audioSurface} />}
    <View className="flex-row items-center gap-3">
      <Action label={t(playLabel)} press={() => command(handle => handle.setPaused(null))} />
      {canSeek && !compactAudio && <>
        <Action label={t('player:backThirty')} press={() => seekBy(-30)} />
        <Action label={t('player:forwardThirty')} press={() => seekBy(30)} />
      </>}
      {!compactAudio && <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>}
    </View>
    {error && <Text accessibilityRole="alert" className="text-osd">{t('player:playbackFailed')}</Text>}
  </View>;

  return <View className="flex-1 bg-black">
    {Surface ? <Surface ref={surface} onSurfaceAttached={onSurfaceAttached} source={network ? undefined : item.uri} style={StyleSheet.absoluteFill} /> : null}
    {comments && state?.trackRevision && !pollError && !(pendingSeek.current && Date.now() < pendingSeek.current.expiresAt
      && Math.abs(state.time - pendingSeek.current.target) > 1)
      ? <DanmakuOverlay display={comments} state={state} failed={commentFailed} /> : null}
    {segment && <View className="absolute z-10 items-end" style={{ bottom: 116 + insets.paddingVertical, end: insets.paddingHorizontal }}>
      <Action primary onFocus={wakeOsd} label={segment.label || t(skipSegmentLabel[segment.kind])} press={() => {
        setPreferTransport(true);
        seekTo(Math.min(duration, segment.end));
      }} />
    </View>}
    <View pointerEvents="box-none" className="flex-1 justify-between" style={[insets, !osdVisible && styles.osdHidden]}>
      <TVFocusGuideView autoFocus style={styles.headerRow}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.titleText} className="text-osd text-lg px-3 py-1">{item.name}</Text>
        {commentMedia && !network?.stream.isLive && <DanmakuControls key={commentMedia.scope + '/' + item.uri}
          media={commentMedia} duration={duration} interact={wakeOsd} onOpen={setMenuOpen} show={showComments} rendererError={commentError} />}
        <Action overlay onFocus={wakeOsd} label={t(group ? 'player:stop' : 'player:backToVideos')} press={close} />
      </TVFocusGuideView>
      <TVFocusGuideView autoFocus style={styles.transportGroup}>
        {error ? <View style={styles.errorBanner}>
          <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
        </View> : null}
        {statistics && state?.statistics ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">
          {[state.statistics.output, state.statistics.hardwareDecoder, state.statistics.videoCodec].filter(Boolean).join(" · ")}
        </Text> : null}
        {statistics && formattedNotice ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">{formattedNotice}</Text> : null}
        <PlaybackMenus key={item.uri} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
          chapterTime={canSeek ? state?.time : undefined} seek={seekTo} onOpenChange={setMenuOpen} onInteract={wakeOsd}
          external={network?.stream.externalSubtitles} loadExternal={network ? loadExternal : undefined} />
        {preview && unavailableSheet !== preview.url && <View pointerEvents="none" style={{ width: previewWidth, height: previewHeight, overflow: 'hidden' }}>
          <Image source={{ uri: preview.url }} resizeMode="stretch" accessible={false} onError={() => setUnavailableSheet(preview.url)}
            style={{ position: 'absolute', width: previewWidth * preview.columns, height: previewHeight * preview.rows,
              left: -previewWidth * preview.column, top: -previewHeight * preview.row }} />
        </View>}
        {duration > 0 ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
        </View> : null}
        <View className="flex-row gap-3 items-center">
          <Action overlay label={t(playLabel)} preferred={preferTransport} onFocus={() => { setPreferTransport(false); wakeOsd(); }}
            press={() => setPaused(null)} />
          {canSeek && <>
            <Action overlay onFocus={() => peek(-30)} onBlur={() => setPreviewTime(undefined)} label={t('player:backThirty')}
              press={() => { peek(-30); seekBy(-30); }} />
            <Action overlay onFocus={() => peek(30)} onBlur={() => setPreviewTime(undefined)} label={t('player:forwardThirty')}
              press={() => { peek(30); seekBy(30); }} />
          </>}
          <Action overlay onFocus={wakeOsd} label={t('common:statistics')} press={() => { wakeOsd(); setStatistics(value => !value); }} />
          <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>
        </View>
        {statistics && output ? <Action overlay onFocus={wakeOsd} label={t('player:outputMode', { mode: t(outputs[output]) })} press={() =>
          command(handle => handle.setVideoOutputMode(output === "auto" ? "gpu" : output === "gpu" ? "direct" : "auto"))} /> : null}
      </TVFocusGuideView>
    </View>
  </View>;
}
