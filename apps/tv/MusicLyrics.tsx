import { lyricText, type TrackLyrics } from '@mediamanager/app-state/music';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceLyricLine } from '@mediamanager/plugin-sdk';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, type ComponentType } from 'react';
import { Text } from './LocalizedText';
import { Pressable, TVTextScrollView, View, type ScrollViewProps } from 'react-native';
import { Action } from './Action';

// The TV component forwards ScrollView props, which its generated declaration omits.
const LyricScrollView = TVTextScrollView as unknown as ComponentType<Pick<ScrollViewProps, 'children' | 'style' | 'accessibilityLabel'>>;

export function MusicLyrics({ lyrics, time, seek }: { lyrics: TrackLyrics; time: number; seek?: (time: number) => void }) {
  const t = useMessages(), list = useRef<FlashListRef<SourceLyricLine>>(null);
  const focused = useRef(false), active = lyrics.activeLine(time);
  const plain = useMemo(() => lyrics.lines.some(line => line.start !== undefined)
    ? undefined : lyrics.lines.map(line => line.text).join('\n'), [lyrics.lines]);
  const follow = useCallback(() => {
    if (active >= 0 && !focused.current) void list.current?.scrollToIndex({ index: active, viewPosition: 0.4, animated: false });
  }, [active, lyrics.lines]);
  useEffect(follow, [follow]);
  if (lyrics.error) return <View className="gap-2">
    <Text accessibilityRole="alert" className="text-ink text-lg">{t(lyrics.error)}</Text>
    <Action label={t('common:retry')} press={lyrics.retry} />
  </View>;
  if (lyrics.loading || !lyrics.lines.length) return <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">
    {t(lyrics.loading ? 'library:loading' : 'library:noLyrics')}
  </Text>;
  if (plain !== undefined) return <LyricScrollView style={{ flex: 1 }} accessibilityLabel={t('library:lyrics')}>
    <Text className="text-ink text-2xl">{plain}</Text>
  </LyricScrollView>;
  return <FlashList ref={list} data={lyrics.lines} extraData={time} style={{ flex: 1 }} keyExtractor={(_, index) => String(index)}
    onLoad={follow} drawDistance={480} maintainVisibleContentPosition={{ disabled: true }}
    renderItem={({ item, index, target }) => {
      const current = index === active, start = item.start;
      const text = <Text style={{ color: current ? '#e5e5ea' : '#aaa', fontSize: current ? 40 : 24, lineHeight: current ? 54 : 32,
        letterSpacing: current ? -0.72 : 0, fontWeight: current ? '600' : '400' }}>
        {current ? lyricText(item, time).map((part, i) => <Text key={i} style={part.current ? { color: 'white', textDecorationLine: 'underline' } : undefined}>
          {part.text}</Text>) : item.text}
      </Text>;
      return seek && start !== undefined && item.text.trim() ? <Pressable focusable={target === 'Cell'} accessibilityRole="button" accessibilityLabel={item.text}
        accessibilityState={{ selected: current }} onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; }}
        onPress={() => seek(start)} className="px-3 py-1 rounded-lg border-2 border-transparent focus:border-white">{text}</Pressable>
        : <View className="px-3 py-1">{text}</View>;
    }} />;
}
