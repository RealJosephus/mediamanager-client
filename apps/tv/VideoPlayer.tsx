import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { AppState, StyleSheet, Text, useTVEventHandler, View, type ViewProps } from "react-native";
import { Action } from "./Action";
import { PlaybackMenus, type TrackControls } from "./PlaybackMenus";
import type { CachedMedia } from "./media-files";

const outputs = { auto: "common:automatic", gpu: "player:gpu", direct: "player:decoderSurface" } as const;
type OutputMode = keyof typeof outputs;
const OSD_IDLE_HIDE_MS = 10_000;
const SEEK_ACCUMULATION_WINDOW_MS = 1000;

interface PlaybackHandle extends TrackControls {
  playbackState(includeStatistics: boolean): Promise<string>;
  setPaused(value: boolean | null): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVideoOutputMode(mode: OutputMode): Promise<void>;
}
interface PlaybackState {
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
export const supportsVideo = requireOptionalNativeModule("TVPlayback") !== null;
const Surface = supportsVideo ? requireNativeView<ViewProps & { ref?: Ref<PlaybackHandle>; source: string }>("TVPlayback") : null;

const styles = StyleSheet.create({
  osdHidden: { opacity: 0 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16 },
  titleText: { flex: 1, flexShrink: 1, backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  scrimPill: { backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
  errorBanner: { backgroundColor: "rgba(58, 18, 18, 0.92)", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6 },
  errorText: { color: "#ffd2cf" },
  progressTrack: { width: "100%", height: 4, borderRadius: 2, backgroundColor: "rgba(255, 255, 255, 0.28)", overflow: "hidden" },
  progressFill: { height: "100%", backgroundColor: "#ffffff" },
  tabularTime: { fontVariant: ["tabular-nums"], backgroundColor: "rgba(10, 10, 10, 0.72)", borderRadius: 10 },
});

export function VideoPlayer({ item, close, insets }: {
  item: CachedMedia; close: () => void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const t = useMessages();
  const surface = useRef<PlaybackHandle>(null);
  const [state, setState] = useState<PlaybackState>();
  const [pollError, setPollError] = useState("");
  const [commandError, setCommandError] = useState("");
  const [statistics, setStatistics] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [preferTransport, setPreferTransport] = useState(true);
  const [osdVisible, setOsdVisible] = useState(true);
  const [interactionTick, setInteractionTick] = useState(0);
  const pendingSeek = useRef<{ target: number; expiresAt: number } | null>(null);

  const wakeOsd = useCallback(() => {
    setOsdVisible(true);
    setInteractionTick(tick => tick + 1);
  }, []);

  useEffect(() => {
    pendingSeek.current = null;
    setPollError("");
    setCommandError("");
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const handle = surface.current;
        if (handle) {
          const value: PlaybackState = JSON.parse(await handle.playbackState(statistics));
          if (active) {
            // Reopening the decoder temporarily clears the duration of the same cached file.
            // Keep its seek controls mounted so the remote retains its focused button.
            setState(previous => value.duration === 0 && !value.error && previous && previous.duration > 0
              ? { ...value, duration: previous.duration, seekable: previous.seekable }
              : value);
            if (value.error) setPollError(value.error);
          }
        }
      } catch (reason) {
        if (active) setPollError(reason instanceof Error && reason.message ? reason.message : t('player:stateUnavailable'));
      }
      if (active) timer = setTimeout(read, 300);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [item.uri, statistics, t]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", nextState => {
      if (nextState !== "active" && surface.current) {
        void surface.current.setPaused(true).catch(() => {});
      }
    });
    return () => subscription.remove();
  }, []);

  const error = commandError || pollError;
  const shouldAutoHide = Boolean(osdVisible && state && !state.paused && !state.ended && !error && !statistics && !menuOpen && state.time >= 1);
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

  const canSeek = Boolean(state && state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0);
  const seekBy = useCallback((delta: number) => {
    if (!canSeek || !state) return;
    const now = Date.now();
    const base = pendingSeek.current && now < pendingSeek.current.expiresAt ? pendingSeek.current.target : state.time;
    const target = Math.min(state.duration, Math.max(0, base + delta));
    pendingSeek.current = { target, expiresAt: now + SEEK_ACCUMULATION_WINDOW_MS };
    command(handle => handle.seek(target));
  }, [canSeek, command, state]);

  const seekTo = useCallback((seconds: number) => {
    pendingSeek.current = { target: seconds, expiresAt: Date.now() + SEEK_ACCUMULATION_WINDOW_MS };
    command(handle => handle.seek(seconds));
  }, [command]);

  useTVEventHandler(useCallback<Parameters<typeof useTVEventHandler>[0]>(event => {
    wakeOsd();
    if (Number(event.eventKeyAction) !== 1) return;
    switch (event.eventType) {
      case "playPause": command(handle => handle.setPaused(null)); break;
      case "play": command(handle => handle.setPaused(false)); break;
      case "pause": command(handle => handle.setPaused(true)); break;
      case "fastForward": seekBy(30); break;
      case "rewind": seekBy(-30); break;
      case "stop": close(); break;
    }
  }, [close, command, seekBy, wakeOsd]));

  const playLabel = state?.ended ? 'common:replay' : state && !state.paused ? 'common:pause' : 'common:play';
  const output = state?.outputMode;
  const duration = state && Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0;
  const rawTime = state && Number.isFinite(state.time) && state.time > 0 ? state.time : 0;
  const displayTime = state?.ended && duration > 0 ? duration : Math.floor(rawTime);
  const progressPercent = osdVisible && duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;
  const formattedNotice = state?.outputNotice
    ? (state.outputNotice.startsWith("Direct playback failed") ? t('player:directOutputFallback') : state.outputNotice)
    : "";

  return <View className="flex-1 bg-black">
    {Surface ? <Surface ref={surface} source={item.uri} style={StyleSheet.absoluteFill} /> : null}
    <View pointerEvents="box-none" className="flex-1 justify-between" style={[insets, !osdVisible && styles.osdHidden]}>
      <View style={styles.headerRow}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.titleText} className="text-osd text-lg px-3 py-1">{item.name}</Text>
        <Action overlay onFocus={wakeOsd} label={t('player:backToVideos')} press={close} />
      </View>
      <View className="gap-2 items-start">
        {error ? <View style={styles.errorBanner}>
          <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
        </View> : null}
        {statistics && state?.statistics ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">
          {[state.statistics.output, state.statistics.hardwareDecoder, state.statistics.videoCodec].filter(Boolean).join(" · ")}
        </Text> : null}
        {statistics && formattedNotice ? <Text style={styles.scrimPill} className="text-osd text-lg px-3 py-1">{formattedNotice}</Text> : null}
        <PlaybackMenus key={item.uri} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
          chapterTime={canSeek ? state?.time : undefined} seek={seekTo} onOpenChange={setMenuOpen} onInteract={wakeOsd} />
        {duration > 0 ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
        </View> : null}
        <View className="flex-row gap-3 items-center">
          <Action overlay label={t(playLabel)} preferred={preferTransport} onFocus={() => { setPreferTransport(false); wakeOsd(); }}
            press={() => command(handle => handle.setPaused(null))} />
          {canSeek && <>
            <Action overlay onFocus={wakeOsd} label={t('player:backThirty')} press={() => seekBy(-30)} />
            <Action overlay onFocus={wakeOsd} label={t('player:forwardThirty')} press={() => seekBy(30)} />
          </>}
          <Action overlay onFocus={wakeOsd} label={t('common:statistics')} press={() => { wakeOsd(); setStatistics(value => !value); }} />
          <Text style={styles.tabularTime} className="text-osd text-lg px-2 py-1">{formatPlaybackTime(displayTime)} / {formatPlaybackTime(duration || NaN)}</Text>
        </View>
        {statistics && output ? <Action overlay onFocus={wakeOsd} label={t('player:outputMode', { mode: t(outputs[output]) })} press={() =>
          command(handle => handle.setVideoOutputMode(output === "auto" ? "gpu" : output === "gpu" ? "direct" : "auto"))} /> : null}
      </View>
    </View>
  </View>;
}
