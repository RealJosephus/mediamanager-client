import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { StyleSheet, Text, useTVEventHandler, View, type ViewProps } from "react-native";
import { Action } from "./Action";
import { PlaybackMenus, type TrackControls } from "./PlaybackMenus";
import type { CachedMedia } from "./media-files";

const outputs = { auto: "common:automatic", gpu: "player:gpu", direct: "player:decoderSurface" } as const;
type OutputMode = keyof typeof outputs;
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

export function VideoPlayer({ item, close, insets }: {
  item: CachedMedia; close: () => void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const t = useMessages();
  const surface = useRef<PlaybackHandle>(null);
  const [state, setState] = useState<PlaybackState>();
  const [error, setError] = useState("");
  const [statistics, setStatistics] = useState(false);
  const [preferTransport, setPreferTransport] = useState(true);
  useEffect(() => {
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
            setError(value.error ?? "");
          }
        }
      } catch (reason) { if (active) setError(reason instanceof Error ? reason.message : t('player:stateUnavailable')); }
      if (active) timer = setTimeout(read, 300);
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [item.uri, statistics]);
  const command = useCallback((run: (handle: PlaybackHandle) => Promise<void>) => {
    if (surface.current) void run(surface.current).catch(reason => setError(String(reason)));
  }, []);
  useTVEventHandler(useCallback<Parameters<typeof useTVEventHandler>[0]>(event => {
    if (Number(event.eventKeyAction) !== 1) return;
    switch (event.eventType) {
      case "playPause": command(handle => handle.setPaused(null)); break;
      case "play": command(handle => handle.setPaused(false)); break;
      case "pause": command(handle => handle.setPaused(true)); break;
    }
  }, [command]));
  const playLabel = state?.ended ? 'common:replay' : state && !state.paused ? 'common:pause' : 'common:play';
  const canSeek = state && state.seekable !== false && Number.isFinite(state.duration) && state.duration > 0;
  const seek = (delta: number) => {
    if (canSeek) command(handle => handle.seek(Math.min(state.duration, Math.max(0, state.time + delta))));
  };
  const output = state?.outputMode;
  return <View className="flex-1 bg-black">
    {Surface ? <Surface ref={surface} source={item.uri} style={StyleSheet.absoluteFill} /> : null}
    <View pointerEvents="box-none" className="flex-1 justify-between" style={insets}>
      <View className="flex-row items-center justify-between">
        <Text numberOfLines={1} className="text-osd bg-canvas text-lg px-3">{item.name}</Text>
        <Action overlay label={t('player:backToVideos')} press={close} />
      </View>
      <View className="gap-2 items-start">
        {error ? <Text accessibilityRole="alert" className="text-osd bg-canvas text-lg">{error}</Text> : null}
        {statistics && state?.statistics ? <Text className="text-osd bg-canvas text-lg">
          {[state.statistics.output, state.statistics.hardwareDecoder, state.statistics.videoCodec].filter(Boolean).join(" · ")}
        </Text> : null}
        {statistics && state?.outputNotice ? <Text className="text-osd bg-canvas text-lg">{state.outputNotice}</Text> : null}
        <PlaybackMenus key={item.uri} revision={state?.trackRevision ?? 0} surface={surface} insets={insets}
          chapterTime={canSeek ? state.time : undefined} seek={seconds => command(handle => handle.seek(seconds))} />
        <View className="flex-row gap-3 items-center">
          <Action overlay label={t(playLabel)} preferred={preferTransport} onFocus={() => setPreferTransport(false)}
            press={() => command(handle => handle.setPaused(null))} />
          {canSeek && <>
            <Action overlay label={t('player:backThirty')} press={() => seek(-30)} />
            <Action overlay label={t('player:forwardThirty')} press={() => seek(30)} />
          </>}
          <Action overlay label={t('common:statistics')} press={() => setStatistics(value => !value)} />
          <Text style={{ fontVariant: ["tabular-nums"] }} className="text-osd bg-canvas text-lg px-2">{formatPlaybackTime(state?.time ?? 0)} / {formatPlaybackTime(state?.duration || NaN)}</Text>
        </View>
        {statistics && output ? <Action overlay label={t('player:outputMode', { mode: t(outputs[output]) })} press={() =>
          command(handle => handle.setVideoOutputMode(output === "auto" ? "gpu" : output === "gpu" ? "direct" : "auto"))} /> : null}
      </View>
    </View>
  </View>;
}
