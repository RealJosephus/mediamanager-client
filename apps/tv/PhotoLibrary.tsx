import { accountChoices } from '@mediamanager/app-state/accounts';
import type { EditMetadata } from '@mediamanager/app-state/admin';
import { usePhotoLibrary, type PhotoSource } from '@mediamanager/app-state/photos';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Text } from './LocalizedText';
import { BackHandler, Image, Pressable, StyleSheet, View } from 'react-native';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { Action, BrowseSearch, LibraryHeading, PageFooter } from './Action';

type Insets = { paddingHorizontal: number; paddingVertical: number };
type Editing = { editMetadata: EditMetadata; editor?: ReactNode };

export function PhotoLibrary({ hub, slots, currentSlot, insets, close, ...editing }: Editing & {
  hub: PhotoSource; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void;
}) {
  const [selected, setSelected] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === selected) ?? slots[0];
  if (!slot) return null;
  return <PhotoGrid key={slot.slotId} slot={slot} slots={slots} client={hub} insets={insets} choose={setSelected} close={close} {...editing} />;
}

function PhotoGrid({ slot, slots, insets, client, choose, close, editMetadata, editor }: Editing & {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; insets: Insets; client: PhotoSource; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const editing = !!editor;
  const gallery = usePhotoLibrary(client, slot.slotId, editing);
  const { route, canLoadMore } = gallery;
  const returning = useRef<{ route: typeof route; id: string }>(undefined);
  const photo = returning.current;
  const returnIndex = photo?.route === route
    ? Math.max(0, gallery.page.entries.findIndex(entry => entry.id === photo.id))
    : gallery.origin?.index ?? 0;
  const back = gallery.nested ? gallery.back : close;
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    if (editing) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, [editing]);

  if (editor) return editor;
  if (gallery.selection) return <TVPhotoLightbox first={gallery.selection} feed={gallery.feed} close={key => {
    returning.current = { route, id: key }; gallery.select(undefined);
  }} />;

  return <View className="flex-1 bg-canvas gap-3" style={insets}>
    <LibraryHeading back={back} title={route.album?.title ?? t('player:photos')} label={gallery.nested ? t('player:backAlbums') : undefined} />
    {slots.length > 1 && <View className="flex-row flex-wrap gap-3">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={slot.slotId === value}
      press={() => choose(value)} />)}</View>}
    <BrowseSearch label={t('player:searchPhotos')} draft={gallery.draft} change={gallery.setDraft}
      query={route.search} search={gallery.search} />
    <FlashList key={JSON.stringify([route.album?.id, route.search])} initialScrollIndex={gallery.page.entries.length ? returnIndex : undefined} data={gallery.page.entries} numColumns={4} drawDistance={480}
      keyExtractor={entry => `${entry.kind}:${entry.id}`}
      ListEmptyComponent={gallery.loading || gallery.failed || canLoadMore ? undefined : <Text className="text-secondary text-lg">{t('player:emptyPhotos')}</Text>}
      ListFooterComponent={<PageFooter more={canLoadMore} loading={gallery.loading} load={gallery.loadMore} retry={gallery.retry}
        error={gallery.failed ? t(canLoadMore ? 'player:photoMoreFailed' : 'player:photoLoadFailed') : undefined} />}
      renderItem={({ item, target, index }) => {
        const edit = editMetadata(slot.slotId, item.metadataPage, item.title, item.metadataPageLabel);
        return <View className="m-1">
          <Pressable accessibilityRole="imagebutton" accessibilityLabel={item.title}
            focusable={target === 'Cell'} hasTVPreferredFocus={target === 'Cell' && index === returnIndex}
            className="rounded-xl p-2 border-2 border-transparent focus:border-white" onPress={() => {
              if (item.kind === 'album') { returning.current = undefined; gallery.openAlbum(item); }
              else gallery.select(item.id);
            }}>
            <View className="aspect-square rounded-lg overflow-hidden bg-stage">
              {target === 'Cell' && item.thumbnailUrl && <Image source={{ uri: item.thumbnailUrl }} resizeMode="cover" style={StyleSheet.absoluteFill} />}
            </View>
            <Text className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
            {item.kind === 'album' && <Text className="text-secondary">{t('player:photoAlbum')}</Text>}
          </Pressable>
          {edit && target === 'Cell' && <Action label={item.metadataPageLabel || t('catalog:editMetadata')} press={() => {
            returning.current = { route, id: item.id };
            edit();
          }} />}
        </View>;
      }} />
  </View>;
}
