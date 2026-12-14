import { cardBadge, cardKey, type CatalogCard } from '@mediamanager/app-state/home';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceName, SourceBadge } from '@mediamanager/app-state/accounts';
import Svg, { Path } from 'react-native-svg';
import { TVFolioSymbol } from './Brand';
import { sourceBadgeCells, tvDesignTokens as tv } from '@mediamanager/design-tokens';
import type { SourceCardShape } from '@mediamanager/plugin-sdk';
import { useEffect, useState, type Ref } from 'react';
import { Text } from './LocalizedText';
import { Animated, Easing, Image, Pressable, StyleSheet, View, type PressableInstance } from 'react-native';
import { Icon } from './Icon';

export interface TVCardActions {
  showSourceBadges: boolean;
  sourceName: SourceName;
  preferredRef?: Ref<PressableInstance>;
  merged: boolean; reduced: boolean; width: number; selection?: string;
  select(entry: CatalogCard, action: 'open' | 'play' | 'series'): void;
  preview(entry?: CatalogCard): void; menu(entry: CatalogCard): void;
}

export const styles = StyleSheet.create({
  row: { gap: 20, paddingHorizontal: 8, paddingVertical: 10 },
  frame: { borderRadius: 12, backgroundColor: '#121212', overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  focused: { outlineColor: tv.focusRingColor, outlineWidth: tv.focusRingWidth, outlineOffset: 4, borderRadius: 12 },
  title: { fontSize: tv.typography.cardTitle.fontSizePx, fontWeight: '500', color: '#f5f5f7', marginTop: 10 },
  label: { fontSize: tv.typography.caption.fontSizePx, color: tv.colors.inkSecondary },
  flag: { position: 'absolute', direction: 'ltr' },
  mark: { position: 'absolute', borderRadius: 7, backgroundColor: 'rgba(12,13,16,.76)', padding: 4, direction: 'ltr' },
  rank: { position: 'absolute', right: 3, bottom: 1, paddingHorizontal: 1, borderRadius: 5,
    backgroundColor: '#0c0d10CC', color: '#fff', fontSize: 17, fontWeight: '600', fontVariant: ['tabular-nums'] },
  unplayed: { position: 'absolute', top: 8, right: 8, backgroundColor: '#0c0d10cc', color: '#fff',
    fontSize: 17, fontWeight: '600', borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3 },
  rail: { width: 72, zIndex: 2, position: 'relative' },
  railBrand: { width: 72, height: 58, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  railButton: { width: 72, height: 64, alignItems: 'center', justifyContent: 'center', borderRadius: 12, marginVertical: 3 },
  railLabel: { position: 'absolute', start: 72, width: 164, color: '#fff', fontSize: 20, fontWeight: '600' },
  backdrop: { position: 'absolute', top: 0, bottom: 0, start: 0, width: 240, backgroundColor: 'rgba(18, 18, 18, 0.96)', borderRightWidth: 1, borderColor: '#262628', borderRadius: 16 },
  modal: { width: '48%', padding: 28, gap: 16, borderRadius: 24, backgroundColor: '#141416', borderWidth: 1, borderColor: '#262628' },
  hero: { height: 560, justifyContent: 'flex-end', alignItems: 'flex-start', overflow: 'hidden' },
});

export function televisionGrid(shape: SourceCardShape, width: number, adjust = 0) {
  const count = shape === 'list' ? 1 : Math.max(1, (shape === 'poster' ? 6 : shape === 'square' ? 5 : 4) + adjust);
  return { count, size: (width - 16 - 20 * (count - 1)) / count,
    ratio: shape === 'poster' ? 2 / 3 : shape === 'square' ? 1 : shape === 'banner' ? 3 : 16 / 9 };
}

function ServerMarks({ badge, compact, list, reduced, height }: {
  badge: SourceBadge; compact?: boolean; list?: boolean; reduced: boolean; height: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [elapsed] = useState(() => new Animated.Value(0));
  const cells = sourceBadgeCells(badge.marks.length);
  const duration = 155 + (cells.at(-1)?.delay ?? 0);
  useEffect(() => {
    if (!badge.stacked) return;
    const timer = setTimeout(() => {
      setExpanded(true);
      if (!reduced) Animated.timing(elapsed, { toValue: duration, duration, easing: Easing.linear, useNativeDriver: true }).start();
    }, 450);
    return () => { clearTimeout(timer); elapsed.stopAnimation(); };
  }, [badge.stacked, duration, elapsed, reduced]);
  const stack = badge.stacked && !expanded;
  const inset = compact ? 0 : list ? 4 : 8, gap = list || compact ? 3 : 5;
  const rows = 1 + Math.max(...cells.map(cell => cell.y));
  const h = Math.min(36, Math.floor((height - 2 * inset - (rows - 1) * gap) / rows));
  const width = (list || compact) && badge.stacked ? 28 : 40;
  const small = h < 30 || width < 40;
  return <View pointerEvents="none" style={[styles.flag, { left: inset, bottom: inset, width, height: h }]}>
    {stack && <>
      <View style={[styles.mark, { width, height: h, left: 8, bottom: 8, backgroundColor: '#27292fcc' }]} />
      <View style={[styles.mark, { width, height: h, left: 4, bottom: 4, backgroundColor: '#80828adb' }]} />
    </>}
    {(stack ? cells.slice(0, 1) : cells).map(({ x, y, delay, more }, index) => {
      const { rank, symbol } = badge.marks[index]!, size = small ? 15 : 22;
      const animated = index > 0 && badge.stacked && !reduced;
      const progress = (from: number, to: number) => elapsed.interpolate({
        inputRange: [delay, delay + 155], outputRange: [from, to], extrapolate: 'clamp',
      });
      return <Animated.View key={rank} style={[styles.mark, { width, height: h, left: x * (width + gap), bottom: y * (h + gap) },
        small && { padding: 2 }, more && { alignItems: 'center', justifyContent: 'center' },
        animated && { opacity: progress(0, 1), transform: [{ translateX: progress(-x * 10, 0) }, { translateY: progress(y * 10, 0) }] }]}>
        {more ? <Icon name="more" size={size} color="#fff" /> : <>
          {symbol === 'app' ? <TVFolioSymbol size={size} /> : symbol
            ? <Svg viewBox="0 0 24 24" width={size} height={size} accessible={false}><Path d={symbol} fill="#eee" /></Svg>
            : <Icon name="server" size={size} color="#eee" />}
          <Text style={[styles.rank, small && { fontSize: 13 }]} numberOfLines={1}>{rank}</Text>
        </>}
      </Animated.View>;
    })}
  </View>;
}

export function TVCard({ entry, shape, actions, first, adjust, tileWidth }: { entry: CatalogCard; shape: SourceCardShape;
  actions: TVCardActions; first: boolean; adjust?: number; tileWidth?: number }) {
  const { card } = entry, layout = televisionGrid(shape, actions.width, adjust);
  const t = useMessages();
  const episode = card.kind === 'episode' && card.seasonNumber !== undefined && card.episodeNumber !== undefined
    ? card.episodeNumberEnd && card.episodeNumberEnd > card.episodeNumber
      ? t('library:episodeRange', { season: card.seasonNumber, episode: card.episodeNumber, end: card.episodeNumberEnd })
      : t('library:episodeCode', { season: card.seasonNumber, episode: card.episodeNumber }) : undefined;
  const title = episode && card.seriesName || card.title;
  const subtitle = episode && card.seriesName ? [episode, card.title].join(' · ') : episode ?? card.seriesName ?? card.year;
  const badge = actions.merged && actions.showSourceBadges ? cardBadge(entry, actions.sourceName) : undefined;
  const url = shape === 'square' || shape === 'poster' ? card.posterUrl ?? card.thumbUrl : card.thumbUrl ?? card.backdropUrl ?? card.posterUrl;
  const [broken, setBroken] = useState<string>();
  const progress = card.duration && card.position > 0 ? Math.min(100, 100 * card.position / card.duration) : 0;
  const preferred = actions.selection ? actions.selection === cardKey(entry) : first;
  return <Pressable accessibilityRole="imagebutton" accessibilityLabel={episode ? [title, episode, card.title].join(' · ') : title}
    accessibilityHint={badge?.title}
    ref={preferred ? actions.preferredRef : undefined} hasTVPreferredFocus={preferred}
    onFocus={() => actions.preview(entry)} onBlur={() => actions.preview()} onPress={() => actions.select(entry, 'open')}
    onLongPress={() => actions.menu(entry)}
    style={({ focused }) => [{ width: tileWidth ?? layout.size, flexDirection: shape === 'list' || tileWidth ? 'row' : 'column', gap: shape === 'list' || tileWidth ? 16 : 0 },
      !!tileWidth && { padding: 16, minHeight: 72, alignItems: 'center', backgroundColor: '#1a1a1c', borderWidth: 1, borderColor: '#262628', borderRadius: 12 },
      focused && styles.focused, focused && !actions.reduced && { transform: [{ scale: 1.035 }] }]}>
    {({ focused }) => <>
      {tileWidth ? <View style={{ width: badge?.stacked ? 90 : 40, height: badge?.stacked ? 68 : 36, alignItems: 'center', justifyContent: 'center' }}>
        {focused && badge ? <ServerMarks badge={badge} compact height={badge.stacked ? 68 : 36} reduced={actions.reduced} /> :
          <Icon name={card.kind === 'library' ? 'library' : 'folder'} size={24} color={tv.colors.inkSecondary} />}
      </View> : <View style={[styles.frame, { width: shape === 'list' ? 140 : layout.size, aspectRatio: layout.ratio }]}>
        {url && broken !== url ? <Image source={{ uri: url }} resizeMode="cover" accessible={false} onError={() => setBroken(url)}
          style={StyleSheet.absoluteFill} /> : <Icon name={card.kind === 'library' ? 'library' : shape === 'square' ? 'music' : 'film'} color="#a1a1a6" />}
        {focused && badge && <ServerMarks badge={badge} list={shape === 'list'} reduced={actions.reduced}
          height={(shape === 'list' ? 140 : layout.size) / layout.ratio} />}
        {!card.played && (card.kind === 'series' || card.kind === 'season') && !!card.unplayedCount &&
          <Text style={styles.unplayed}>{card.unplayedCount}</Text>}
        {progress > 0 && <View style={{ backgroundColor: '#fff', position: 'absolute', bottom: 0, start: 0, height: 2, width: `${progress}%` }} />}
      </View>}
      <View style={tileWidth ? { flex: 1 } : undefined}>
        <Text style={[styles.title, !!tileWidth && { marginTop: 0 }]} numberOfLines={1}>{title}</Text>
        {!!subtitle && <Text style={styles.label} numberOfLines={1}>{subtitle}</Text>}
      </View>
      {!!tileWidth && <Icon name="chevron-right" size={20} color={tv.colors.inkSecondary} />}
    </>}
  </Pressable>;
}
