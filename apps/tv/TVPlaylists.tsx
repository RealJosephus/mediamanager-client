import { removalMessage, useMediaList, type ListProps } from '@mediamanager/app-state/playlists';
import { useMessages } from '@mediamanager/i18n/react';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { FlashList } from '@shopify/flash-list';
import { Text } from './LocalizedText';
import { Image, Pressable, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal } from './LocalizedModal';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { Action } from './Action';
import { styles } from './TVCard';

export function TVPlaylists(props: ListProps) {
  const { route, account, navigation, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const title = route.itemIds ? t('catalog:addToPlaylist') : list?.title ?? route.title ?? t('catalog:playlistTitle');
  const footer = <View className="gap-3 p-3">
    {(loading || state.saving) && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {!!problem && <Text accessibilityRole="alert" className="text-red-200 text-lg">{problem}</Text>}
    {error && <View className="flex-row gap-3 items-center">
      <Text accessibilityRole="alert" className="flex-1 text-red-200 text-lg">{t(error)}</Text>
      <Action label={t('catalog:refresh')} disabled={disabled} press={state.retry} />
    </View>}
    {state.next != null && <Action label={t('home:more')} disabled={disabled} press={state.more} />}
  </View>;
  const selected = list?.entries.findIndex(row => row.index === state.focus) ?? -1;
  if (state.feed && state.photo) return <TVPhotoLightbox feed={state.feed} first={state.photo} close={state.closePhoto} />;
  return <Modal onRequestClose={state.back} transparent>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={[styles.modal, { width: '90%', height: '90%' }]}>
        {removing ? <View className="gap-6 justify-center flex-1">
          <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{removing.card.title}</Text>
          <Text className="text-ink text-xl">{t(removalMessage(removing))}</Text>
          <View className="flex-row gap-4">
            <Action label={t('common:cancel')} preferred press={state.back} />
            <Action label={t('catalog:playlistRemove')} press={state.remove} />
          </View>
        </View> : <>
          <View className="flex-row gap-4 items-center">
            <View className="flex-1 gap-1">
              <Text accessibilityRole="header" className="text-ink text-3xl font-semibold" numberOfLines={2}>{title}</Text>
              <Text className="text-secondary text-lg">{[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')}</Text>
            </View>
            <Action label={t(navigation.nested ? 'library:musicBack' : 'common:close')} preferred={selected < 0}
              disabled={state.saving} press={state.back} />
          </View>
          {saved ? <Text accessibilityLiveRegion="polite" className="text-ink text-xl">{t('catalog:playlistSaved')}</Text> :
            list ? <FlashList key={list.id} data={list.entries} keyExtractor={row => String(row.index)}
              initialScrollIndex={selected < 0 ? undefined : selected}
              ListHeaderComponent={<View className="gap-3">
                {!!list.overview && <Text className="text-secondary text-lg">{list.overview}</Text>}
                {list.kind === 'playlist' && !list.editable && <Text className="text-secondary text-lg">{t('catalog:readOnlyList')}</Text>}
                {list.total != null && <Text className="text-secondary text-lg">{list.entries.length === 1 ? t('catalog:showingOne') : t('catalog:shown', { count: list.entries.length })} / {list.total}</Text>}
              </View>}
              ListEmptyComponent={list.next == null ? <Text className="text-secondary text-lg">{t('catalog:emptyList')}</Text> : undefined}
              ListFooterComponent={footer}
              renderItem={({ item: member, index, target }) => {
                const { card } = member, url = card.thumbUrl ?? card.posterUrl;
                const before = list.entries[index - 1], after = list.entries[index + 1];
                const hint = [card.seriesName, card.year, card.duration > 0 && formatPlaybackTime(card.duration),
                  card.played && t('library:watched'), card.missing && t('library:missing'),
                  member.firstCopyOnly && t('catalog:firstCopy')].filter(Boolean).join(' · ');
                return <View className="flex-row items-center gap-4 p-3">
                  <Pressable onPress={() => state.activate(member)} disabled={disabled || card.missing}
                    focusable={target === 'Cell' && !card.missing} hasTVPreferredFocus={selected === index}
                    accessibilityLabel={card.title} accessibilityRole="button"
                    style={({ focused }) => [{ padding: 8, flex: 1, flexDirection: 'row', alignItems: 'center', gap: 16 }, focused && styles.focused]}>
                    <Text className="text-secondary text-lg">{member.index + 1}</Text>
                    {url && <Image source={{ uri: url }} style={{ width: 90, height: 56, borderRadius: 8 }} />}
                    <View className="flex-1">
                      <Text className="text-ink text-xl" numberOfLines={2}>{card.title}</Text>
                      {!!hint && <Text className="text-secondary text-lg">{hint}</Text>}
                    </View>
                  </Pressable>
                  {member.canMove && <>
                    <Action label={t('library:moveUp')} disabled={disabled || !before} focusable={target === 'Cell'}
                      press={() => before && state.move(member, before.index)} />
                    <Action label={t('library:moveDown')} disabled={disabled || !after} focusable={target === 'Cell'}
                      press={() => after && state.move(member, after.index)} />
                  </>}
                  {member.canRemove && <Action label={t('catalog:playlistRemove')} disabled={disabled} focusable={target === 'Cell'}
                    press={() => state.confirm(member)} />}
                </View>;
              }} /> :
              <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 16, padding: 10 }}>
                {route.itemIds && <>
                  <Text className="text-ink text-xl">{route.title}</Text>
                  <View className="flex-row gap-4 items-center">
                    <TextInput className="flex-1 bg-stage text-ink text-xl rounded-lg px-4 py-2" value={state.name}
                      placeholder={t('catalog:playlistName')} accessibilityLabel={t('catalog:playlistName')}
                      onChangeText={state.rename} editable={!state.saving} onSubmitEditing={state.create} />
                    <Action primary label={t('catalog:playlistAddNew')} disabled={disabled || !state.name.trim()} press={state.create} />
                  </View>
                  {!!directory?.entries.length && <Text className="text-secondary text-lg">{t('catalog:chooseList')}</Text>}
                </>}
                {directory?.entries.map(card => <Action key={card.id} label={card.title} icon={route.itemIds ? 'plus' : 'library'}
                  disabled={disabled} press={() => state.choose(card)} />)}
                {directory && !directory.entries.length && !directory.next &&
                  <Text className="text-secondary text-lg">{t('catalog:playlistNone')}</Text>}
                {footer}
              </ScrollView>}
        </>}
      </TVFocusGuideView>
    </View>
  </Modal>;
}
