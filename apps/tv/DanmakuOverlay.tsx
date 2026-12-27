import { commentDefaults, commentMaskMode, type CommentLayout, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import type { CommentSession } from './danmaku-runtime';
import { commentLayers, lineMetrics, windowSeconds, type LineMetrics, type TVComment } from './danmaku-timeline';
import { playingLanes, protectComments } from './danmaku-rows';
import type { PlaybackState } from './VideoPlayer';

import { MaskedCommentWindow, type TVMaskTarget } from './MaskedCommentWindow';

export interface CommentDisplay {
  session: CommentSession; revision: number; settings: DanmakuSettings;
  toggleMask(key: 'unmaskControls' | 'unmaskFixed'): void;
}
const Cue = memo(function Cue({ cue, width, metrics, layout, clock }: {
  cue: TVComment; layout: CommentLayout; width: number; metrics: LineMetrics; clock: Animated.Value;
}) {
  const [ink, setInk] = useState(0);
  const { top, font: fontSize, lineHeight, step } = metrics;
  const opacity = useMemo(() => clock.interpolate({
    inputRange: [cue.start - 0.001, cue.start, cue.end - 0.001, cue.end], outputRange: [0, layout.opacity / 100, layout.opacity / 100, 0], extrapolate: 'clamp',
  }), [clock, cue.start, cue.end, layout.opacity]);
  const x = useMemo(() => clock.interpolate({
    inputRange: [cue.start, cue.end], outputRange: [width, -ink], extrapolate: 'clamp',
  }), [clock, cue.start, cue.end, width, ink]);
  return <Animated.View style={{ position: 'absolute', left: 0, width, top: cue.y ?? top + step * cue.lane,
    alignItems: cue.moving ? 'flex-start' : 'center', opacity: cue.moving && !ink ? 0 : opacity,
    transform: cue.moving ? [{ translateX: x }] : undefined }}>
    <Text numberOfLines={1} allowFontScaling={false} onLayout={cue.moving ? event => setInk(event.nativeEvent.layout.width) : undefined}
      style={{ maxWidth: width, fontSize, lineHeight, includeFontPadding: false, color: cue.color, fontWeight: '600',
        textShadowColor: 'black', textShadowOffset: { width: 1, height: 1 }, textShadowRadius: 2 }}>{cue.text}</Text>
  </Animated.View>;
});

export function DanmakuOverlay({ display, state, failed, mask, controls }: {
  display: CommentDisplay; state: PlaybackState; failed(): void; mask?: TVMaskTarget;
  controls?: { top: number; bottom: number };
}) {
  const { session, revision, settings } = display;
  const { offset, layout = commentDefaults } = settings;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const metrics = useMemo(() => lineMetrics(size.height, layout, controls), [size.height, layout, controls]);
  const [window, setWindow] = useState<{ start: number; cues: TVComment[]; revision: number }>();
  const time = state.time - offset;
  const rate = state.levels?.rate ?? 1;
  const start = Math.floor(time / windowSeconds) * windowSeconds;
  const [clock] = useState(() => new Animated.Value(0));
  const visible = window && window.revision === revision && time >= window.start && time < window.start + 2 * windowSeconds;
  const mode = mask ? commentMaskMode(settings, !!controls) : 'off';
  const active = visible && !state.ended ? window.cues : undefined;
  const blocked = state.subtitleRows ?? 0;
  const playing = blocked && active ? playingLanes(active, time) : 0;
  const previous = useMemo(() => new Map<number, number>(), [session, revision, metrics, state.trackRevision]);
  // Only rebuild the ASS scene when a lane, the viewport or the occupied bands change.
  const placement = useMemo(() => protectComments(active, playing, previous, blocked, size.height, metrics),
    [active, playing, previous, blocked, size.height, metrics]);
  useLayoutEffect(() => {
    previous.clear();
    placement.positions.forEach((y, lane) => previous.set(lane, y));
  }, [previous, placement]);
  const { overlay, masked } = useMemo(() => commentLayers(placement.cues, mode), [placement, mode]);
  const drawing = overlay.length > 0;
  const last = useRef<number>(NaN);
  useLayoutEffect(() => {
    const delta = state.time - last.current;
    last.current = state.time;
    if (!drawing) return;
    clock.setValue(time);
    if (state.paused || state.ended || state.buffering || !Number.isFinite(delta) || delta <= 0 || delta > 0.8 * rate) return;
    // Correct to each native PTS sample. Coast for at most one poll plus bridge latency.
    const animation = Animated.timing(clock, { toValue: time + 0.4 * rate, duration: 400,
      easing: Easing.linear, useNativeDriver: true, isInteraction: false });
    animation.start();
    return () => animation.stop();
  }, [clock, state.time, state.paused, state.buffering, state.ended, time, rate, drawing]);
  useEffect(() => {
    let active = true;
    void session.call<TVComment[]>('window', start).then(cues => {
      if (active) setWindow({ start, cues, revision });
    }, () => { if (active) failed(); });
    return () => { active = false; };
  }, [session, revision, start, failed]);
  return <View style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]} pointerEvents="none" accessible={false}
    importantForAccessibility="no-hide-descendants" accessibilityElementsHidden onLayout={({ nativeEvent: { layout } }) => {
      setSize({ width: layout.width, height: layout.height });
    }}>
    {!!size.width && !!size.height && <>
      {mask && <MaskedCommentWindow target={mask} metrics={metrics} layout={layout} loaded={!!visible}
        cues={masked} {...size} offset={offset} />}
      {overlay.map(cue => <Cue key={cue.lane + '/' + cue.start} cue={cue} layout={layout} clock={clock}
        width={size.width} metrics={metrics} />)}
    </>}
  </View>;
}
