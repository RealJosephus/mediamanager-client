import { chapterTitleAt, timelineChapters, useTimelineSheets, useNativePreview, type NativePreviewSource, type TimelineFrame } from '@mediamanager/app-state/timeline';
import { tvDesignTokens as tv } from '@mediamanager/design-tokens';
import { formatPlaybackTime, inlineStep } from '@mediamanager/i18n';
import { useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import type { SourceChapter, SourceTimelinePreview } from '@mediamanager/plugin-sdk';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { AppState, BackHandler, findNodeHandle, Image, Pressable, type PressableInstance, StyleSheet, TVFocusGuideView, useTVEventHandler, View } from 'react-native';
import { TVControlsActive } from './Action';

const styles = StyleSheet.create({
  row: { flex: 1, minWidth: 0, zIndex: 2 },
  band: { height: 44, justifyContent: 'center', borderRadius: 8, paddingHorizontal: 8 },
  focus: { outlineColor: tv.focusRingColor, outlineWidth: tv.focusRingWidth, outlineOffset: 4, backgroundColor: '#0a0a0ad9' },
  rail: { height: 8, borderRadius: 4, backgroundColor: '#ffffff47', justifyContent: 'center' },
  idle: { transform: [{ scaleY: 0.5 }] },
  fill: { backgroundColor: '#ffffff', height: '100%', borderRadius: 4 },
  handle: { width: 16, height: 16, position: 'absolute', marginStart: -8, borderRadius: 8, backgroundColor: '#ffffff' },
  bubble: { position: 'absolute', bottom: 70, alignItems: 'center', gap: 6 },
  audioRail: { transform: [{ translateY: 13 }] },
  audioBubble: { bottom: 15 },
  audioTime: { paddingVertical: 0 },
  image: { width: 160, height: 90, justifyContent: 'center', alignItems: 'center', backgroundColor: '#000000', borderRadius: 8, overflow: 'hidden' },
  time: { color: '#e5e5ea', fontSize: 20, fontVariant: ['tabular-nums'], backgroundColor: '#0a0a0aed', borderRadius: 12, paddingVertical: 6, paddingHorizontal: 12 },
});

function Thumbnail({ tile, sheets }: { tile: TimelineFrame; sheets: ReturnType<typeof useTimelineSheets> }) {
  const { url, columns, rows, row, column } = tile;
  const [ready, setReady] = useState(sheets.cached(url));
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (sheets.cached(url)) return;
    let active = true;
    const wait = setTimeout(() => setReady(true), 220);
    void Image.queryCache?.([url]).then(cached => {
      if (active && cached[url]) { clearTimeout(wait); setReady(true); }
    }).catch(() => {});
    return () => { active = false; clearTimeout(wait); };
  }, [url, sheets]);
  const settle = useCallback((loaded: boolean) => {
    sheets.settle(url, loaded);
    setVisible(loaded);
    setReady(loaded);
  }, [sheets, url]);
  useEffect(() => {
    if (!ready || visible) return;
    const deadline = setTimeout(() => settle(false), 800);
    return () => clearTimeout(deadline);
  }, [ready, visible, settle]);
  if (!ready) return null;
  const ratio = Number.isFinite(tile.aspectRatio) && tile.aspectRatio > 0 ? tile.aspectRatio : 16 / 9;
  const width = Math.min(160, 90 * ratio), height = width / ratio;
  return <View style={[styles.image, !visible && { position: 'absolute', opacity: 0 }]}>
    <View style={{ width, height, overflow: 'hidden', direction: 'ltr' }}>
      <Image source={{ uri: url }} resizeMode="stretch" accessible={false} onLoad={() => settle(true)} onError={() => settle(false)}
        style={{ position: 'absolute', width: width * columns, height: height * rows, start: -width * column, top: -height * row }} />
    </View>
  </View>;
}

interface Props {
  time: number; duration: number; seekable: boolean; peek?: number;
  audioOnly?: boolean;
  chapters?: readonly SourceChapter[]; preview?: SourceTimelinePreview;
  nativePreview?: NativePreviewSource;
  back: number; forward: number; down?: number;
  onAnchor(handle?: number): void;
  onFocusChange?(focused: boolean): void;
  seek(position: number): void;
  returnFocus(): void;
}

export function TVTimeline({ time, duration, seekable, audioOnly, peek, chapters, preview, nativePreview, back, forward, down, onAnchor, onFocusChange, seek, returnFocus }: Props) {
  const t = useMessages(), layout = useInterfaceDirection();
  const [foreground, setForeground] = useState(() => !AppState.currentState || AppState.currentState === 'active');
  useEffect(() => {
    const visibility = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => visibility.remove();
  }, []);
  const active = useContext(TVControlsActive) && seekable && foreground;
  const attach = useCallback((button: PressableInstance | null) => {
    onAnchor(button ? findNodeHandle(button) ?? undefined : undefined);
  }, [onAnchor]);
  const sheets = useTimelineSheets(preview, nativePreview?.revision);
  const [width, setWidth] = useState(0);
  const [draft, setDraft] = useState<number>();
  const position = useRef<number | undefined>(undefined);
  const repeat = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const stop = useCallback(() => { clearInterval(repeat.current); repeat.current = undefined; }, []);
  const blur = useCallback(() => {
    stop();
    position.current = undefined;
    setDraft(undefined);
    onFocusChange?.(false);
  }, [onFocusChange, stop]);
  const close = useCallback((commit: boolean) => {
    const target = position.current;
    if (target === undefined) return;
    blur();
    returnFocus();
    if (commit && active) seek(Math.min(duration, target));
  }, [blur, returnFocus, active, duration, seek]);
  const move = useCallback((direction: number, multiplier = 1) => {
    if (!active || position.current === undefined) return;
    const delta = direction > 0 ? forward : -back;
    position.current = Math.min(duration, Math.max(0, position.current + multiplier * delta));
    setDraft(position.current);
  }, [active, forward, back, duration]);
  useTVEventHandler(useCallback<Parameters<typeof useTVEventHandler>[0]>(event => {
    if (position.current === undefined || !active) return;
    const key = event.eventType;
    if (!['left', 'right', 'swipeLeft', 'swipeRight', 'longLeft', 'longRight'].includes(key)) return;
    const direction = inlineStep(key.toLowerCase().endsWith('right'), layout);
    const pressed = Number(event.eventKeyAction) === 0;
    if (key.startsWith('long')) {
      if (!pressed) { stop(); return; }
      if (repeat.current !== undefined) return;
      const start = Date.now();
      move(direction);
      repeat.current = setInterval(() => {
        const elapsed = Date.now() - start;
        move(direction, elapsed > 2000 ? 4 : elapsed > 900 ? 2 : 1);
      }, 225);
    } else if (!pressed) {
      stop();
      move(direction);
    }
  }, [active, layout, move, stop]));
  const focused = draft !== undefined;
  useEffect(() => {
    if (!focused) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (position.current === undefined) return false;
      close(false);
      return true;
    });
    return () => back.remove();
  }, [focused, close]);
  useEffect(() => { if (!active) blur(); }, [active, blur]);
  useEffect(() => () => { stop(); onFocusChange?.(false); }, [stop, onFocusChange]);
  const current = Math.max(0, Math.min(duration, draft ?? time));
  const progress = (current / duration * 100 + '%') as `${number}%`;
  const target = draft ?? peek;
  const tile = sheets.frame(target);
  const local = useNativePreview(active ? nativePreview : undefined, tile ? undefined : target);
  const markers = useMemo(() => timelineChapters(chapters), [chapters]);
  const title = chapterTitleAt(markers, target ?? current);
  const values = { position: formatPlaybackTime(current), duration: formatPlaybackTime(duration) };
  const description = title && (focused || peek === undefined)
    ? t('player:seekChapterPosition', { ...values, chapter: title }) : t('player:seekPosition', values);
  const size = Math.min(320, width);
  const offset = target === undefined ? 0 : Math.min(width - size, Math.max(0, 8 + (width - 16) * target / duration - size / 2));
  return <TVFocusGuideView trapFocusLeft trapFocusRight style={styles.row} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
    <Pressable ref={attach} focusable={active} disabled={!active} accessible={active} accessibilityRole="adjustable" accessibilityLabel={t('player:seek')}
      accessibilityHint={t('player:seekRemoteKeys')} nextFocusDown={down}
      accessibilityValue={{ min: 0, max: Math.ceil(duration), now: Math.floor(current), text: description }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'activate' }]}
      onAccessibilityAction={event => {
        const action = event.nativeEvent.actionName;
        if (!active) return;
        if (position.current === undefined) { position.current = current; onFocusChange?.(true); setDraft(current); }
        if (action === 'activate') close(true);
        else move(action === 'increment' ? 1 : -1);
      }}
      onFocus={() => {
        if (!active) return;
        position.current = current;
        setDraft(current);
        onFocusChange?.(true);
      }} onBlur={blur} onPress={() => close(true)} style={[styles.band, focused && styles.focus]}>
      <View style={[styles.rail, !focused && styles.idle, focused && audioOnly && styles.audioRail]}>
        <View style={[styles.fill, { width: progress }]} />
        {focused && <View style={[styles.handle, { start: progress }]} />}
      </View>
    </Pressable>
    {active && target !== undefined && width > 0 && <View pointerEvents="none" importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden style={[styles.bubble, audioOnly && styles.audioBubble, { start: offset, width: size }]}>
      {tile && <Thumbnail key={tile.url} tile={tile} sheets={sheets} />}
      {local && <Image key={target} source={{ uri: local }} style={styles.image} resizeMode="contain" accessible={false} />}
      <Text style={[styles.time, audioOnly && styles.audioTime]} numberOfLines={1} ellipsizeMode="head">{[title, formatPlaybackTime(target)].filter(Boolean).join(' · ')}</Text>
    </View>}
  </TVFocusGuideView>;
}
