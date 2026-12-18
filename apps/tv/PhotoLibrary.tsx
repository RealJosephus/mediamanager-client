import { accountChoices } from '@mediamanager/app-state/accounts';
import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { BackHandler, Image, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { Action, LibraryHeading } from './Action';

type Insets = { paddingHorizontal: number; paddingVertical: number };

export function PhotoLibrary({ hub, slots, currentSlot, insets, close }: {
  hub: { browsePhotos: LoadPhotos }; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void;
}) {
  const [selected, setSelected] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === selected) ?? slots[0];
  const load: LoadPhotos = useCallback((...args) => hub.browsePhotos(...args), [hub]);
  if (!slot) return null;
  return <PhotoGrid key={slot.slotId} slot={slot} slots={slots} load={load} insets={insets} choose={setSelected} close={close} />;
}

function PhotoGrid({ slot, slots, insets, load, choose, close }: {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; insets: Insets; load: LoadPhotos; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const gallery = usePhotoLibrary(load, slot.slotId);
  const [draft, setDraft] = useState('');
  const returning = useRef<string | undefined>(undefined);
  const returnIndex = Math.max(0, gallery.page.entries.findIndex(entry => entry.id === returning.current));

  const back = () => {
    const parent = gallery.backAlbum();
    if (parent) { setDraft(parent.search); returning.current = parent.id; }
    else close();
  };
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, []);

  if (gallery.selection) return <TVPhotoLightbox first={gallery.selection} feed={gallery.feed} close={key => {
    returning.current = key; gallery.select(undefined);
  }} />;

  return <View className="flex-1 bg-canvas gap-3" style={insets}>
    <LibraryHeading back={back} title={gallery.title ?? t('player:photos')} label={gallery.title ? t('player:backAlbums') : undefined} />
    {slots.length > 1 && <View className="flex-row flex-wrap gap-3">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={slot.slotId === value}
      press={() => choose(value)} />)}</View>}
    <TextInput className="bg-stage text-ink rounded-lg px-4 py-2 text-xl" accessibilityLabel={t('library:search')}
      value={draft} onChangeText={value => { setDraft(value); if (!value) gallery.setSearch(''); }} onSubmitEditing={() => gallery.setSearch(draft.trim())} />
    {gallery.loading && !gallery.failed && gallery.page.next === null && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {gallery.failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-osd">{t(gallery.page.next === null ? 'player:photoLoadFailed' : 'player:photoMoreFailed')}</Text>
      <Action label={t(gallery.loading ? 'library:loading' : 'common:retry')} pending={gallery.loading} press={gallery.retry} />
    </View>}
    <FlashList key={gallery.albumId ?? 'root'} initialScrollIndex={gallery.page.entries.length ? returnIndex : undefined} data={gallery.page.entries} numColumns={4} drawDistance={480}
      keyExtractor={entry => `${entry.kind}:${entry.id}`}
      ListEmptyComponent={gallery.loading || gallery.failed ? undefined : <Text className="text-secondary text-lg">{t('player:emptyPhotos')}</Text>}
      ListFooterComponent={gallery.page.next === null || gallery.failed ? undefined :
        <Action label={t(gallery.loading ? 'library:loading' : 'library:loadMore')} pending={gallery.loading} press={gallery.loadMore} />}
      renderItem={({ item, target, index }) => <Pressable accessibilityRole="imagebutton" accessibilityLabel={item.title}
        focusable={target === 'Cell'} hasTVPreferredFocus={target === 'Cell' && index === returnIndex}
        className="m-1 rounded-xl p-2 border-2 border-transparent focus:border-white" onPress={() => {
          if (item.kind === 'album') { setDraft(''); gallery.openAlbum(item); }
          else gallery.select(item.id);
        }}>
        <View className="aspect-square rounded-lg overflow-hidden bg-stage">
          {target === 'Cell' && item.thumbnailUrl && <Image source={{ uri: item.thumbnailUrl }} resizeMode="cover" style={StyleSheet.absoluteFill} />}
        </View>
        <Text className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
        {item.kind === 'album' && <Text className="text-secondary">{t('player:photoAlbum')}</Text>}
      </Pressable>} />
  </View>;
}
