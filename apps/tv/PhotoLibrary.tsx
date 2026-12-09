import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, Image, Pressable, StyleSheet, Text, TextInput, TVFocusGuideView, View } from 'react-native';
import { Action } from './Action';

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
  const [imageError, setImageError] = useState<string>();
  const returning = useRef<string | undefined>(undefined);
  const photo = gallery.photo;

  const back = () => {
    if (photo) { returning.current = photo.id; gallery.select(undefined); }
    else if (gallery.title) { setDraft(''); gallery.backAlbum(); }
    else close();
  };
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, []);

  if (photo) return <View className="flex-1 bg-black">
    {imageError !== photo.id && <Image key={photo.id} source={{ uri: photo.imageUrl }} resizeMode="contain" style={StyleSheet.absoluteFill}
      accessibilityLabel={photo.title} onError={() => setImageError(photo.id)} />}
    <View pointerEvents="box-none" className="flex-1 justify-between" style={insets}>
      <TVFocusGuideView autoFocus style={{ flexDirection: 'row', gap: 12 }}>
        <Action label={t('player:backToPhotos')} preferred press={back} />
        {gallery.previous && <Action label={t('player:previousPhoto')} press={() => gallery.step(-1)} />}
        {gallery.next && <Action label={t('player:nextPhoto')} press={() => gallery.step(1)} />}
      </TVFocusGuideView>
      <Text accessibilityLiveRegion="polite" className="text-osd text-xl self-start bg-canvas px-3 py-1">
        {imageError === photo.id ? t('player:photoUnavailable') : gallery.failed ? t('library:requestError') : photo.title}
      </Text>
    </View>
  </View>;

  return <View className="flex-1 bg-canvas gap-3" style={insets}>
    <View className="flex-row items-center gap-3">
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold">{gallery.title ?? t('player:photos')}</Text>
      <Action label={gallery.title ? 'Back to albums' : t('common:close')} press={back} />
    </View>
    {slots.length > 1 && <View className="flex-row flex-wrap gap-3">{slots.map(entry => <Action key={entry.slotId}
      label={entry.username ? `${entry.serverName} · ${entry.username}` : entry.serverName} checked={slot.slotId === entry.slotId}
      press={() => choose(entry.slotId)} />)}</View>}
    <TextInput className="bg-stage text-ink rounded-lg px-4 py-2 text-xl" accessibilityLabel={t('library:search')}
      value={draft} onChangeText={setDraft} onSubmitEditing={() => gallery.setSearch(draft.trim())} />
    {gallery.loading && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {gallery.failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-osd">{t('library:requestError')}</Text>
      <Action label={t('common:retry')} press={gallery.retry} />
    </View>}
    <FlashList data={gallery.page.entries} numColumns={4} drawDistance={480}
      keyExtractor={entry => `${entry.kind}:${entry.id}`}
      ListEmptyComponent={gallery.loading || gallery.failed ? undefined : <Text className="text-secondary text-lg">No photos or albums found.</Text>}
      ListFooterComponent={gallery.page.next === null ? undefined : <Action label={t('library:loadMore')} press={gallery.loadMore} />}
      renderItem={({ item, target, index }) => <Pressable accessibilityRole="imagebutton" accessibilityLabel={item.title}
        focusable={target === 'Cell'} hasTVPreferredFocus={target === 'Cell' && (returning.current ? returning.current === item.id : index === 0)}
        className="m-1 rounded-xl p-2 border-2 border-transparent focus:border-white" onPress={() => {
          if (item.kind === 'album') { setDraft(''); gallery.openAlbum(item); }
          else { setImageError(undefined); gallery.select(item.id); }
        }}>
        <View className="aspect-square rounded-lg overflow-hidden bg-stage">
          {target === 'Cell' && item.thumbnailUrl && <Image source={{ uri: item.thumbnailUrl }} resizeMode="cover" style={StyleSheet.absoluteFill} />}
        </View>
        <Text className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
        {item.kind === 'album' && <Text className="text-secondary">Album</Text>}
      </Pressable>} />
  </View>;
}
