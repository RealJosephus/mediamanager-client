import { cardBadge, cardKey, type CatalogCard } from '@mediamanager/app-state/home';
import type { SourceName } from '@mediamanager/app-state/accounts';
import { tvDesignTokens as tv } from '@mediamanager/design-tokens';
import type { SourceCardShape } from '@mediamanager/plugin-sdk';
import { useState, type Ref } from 'react';
import { Text } from './LocalizedText';
import { Image, Pressable, StyleSheet, View, type PressableInstance } from 'react-native';
import { Icon } from './Icon';

export interface TVCardActions {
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
  flag: { backgroundColor: '#000b', position: 'absolute', top: 8, end: 8, maxWidth: '80%', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 16 },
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

export function TVCard({ entry, shape, actions, first, adjust, tileWidth }: { entry: CatalogCard; shape: SourceCardShape;
  actions: TVCardActions; first: boolean; adjust?: number; tileWidth?: number }) {
  const { card } = entry, layout = televisionGrid(shape, actions.width, adjust);
  const badge = actions.merged ? cardBadge(entry, actions.sourceName) : undefined;
  const url = shape === 'square' || shape === 'poster' ? card.posterUrl ?? card.thumbUrl : card.thumbUrl ?? card.backdropUrl ?? card.posterUrl;
  const [broken, setBroken] = useState<string>();
  const progress = card.duration && card.position > 0 ? Math.min(100, 100 * card.position / card.duration) : 0;
  const preferred = actions.selection ? actions.selection === cardKey(entry) : first;
  return <Pressable accessibilityRole="imagebutton" accessibilityLabel={card.title}
    accessibilityHint={badge?.title}
    ref={preferred ? actions.preferredRef : undefined} hasTVPreferredFocus={preferred}
    onFocus={() => actions.preview(entry)} onBlur={() => actions.preview()} onPress={() => actions.select(entry, 'open')}
    onLongPress={() => actions.menu(entry)}
    style={({ focused }) => [{ width: tileWidth ?? layout.size, flexDirection: shape === 'list' || tileWidth ? 'row' : 'column', gap: shape === 'list' || tileWidth ? 16 : 0 },
      !!tileWidth && { padding: 16, minHeight: 72, alignItems: 'center', backgroundColor: '#1a1a1c', borderWidth: 1, borderColor: '#262628', borderRadius: 12 },
      focused && styles.focused, focused && !actions.reduced && { transform: [{ scale: 1.035 }] }]}>
    {tileWidth ? <Icon name={card.kind === 'library' ? 'library' : 'folder'} size={24} color={tv.colors.inkSecondary} /> : <View style={[styles.frame, { width: shape === 'list' ? 140 : layout.size, aspectRatio: layout.ratio }]}>
      {url && broken !== url ? <Image source={{ uri: url }} resizeMode="cover" accessible={false} onError={() => setBroken(url)}
        style={StyleSheet.absoluteFill} /> : <Icon name={card.kind === 'library' ? 'library' : shape === 'square' ? 'music' : 'film'} color="#a1a1a6" />}
      {badge && <View style={styles.flag}><Text numberOfLines={1} className="text-ink text-lg">{badge.text}</Text></View>}
      {progress > 0 && <View style={{ backgroundColor: '#fff', position: 'absolute', bottom: 0, start: 0, height: 2, width: `${progress}%` }} />}
    </View>}
    <View style={tileWidth ? { flex: 1 } : undefined}>
      <Text style={[styles.title, !!tileWidth && { marginTop: 0 }]} numberOfLines={1}>{card.title}</Text>
      {!!tileWidth && badge && <Text style={styles.label} numberOfLines={1}>{badge.text}</Text>}
      {!!(card.seriesName || card.year) && <Text style={styles.label} numberOfLines={1}>{card.seriesName ?? card.year}</Text>}
    </View>
    {!!tileWidth && <Icon name="chevron-right" size={20} color={tv.colors.inkSecondary} />}
  </Pressable>;
}
