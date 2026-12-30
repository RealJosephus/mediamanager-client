import { catalogCount } from '@mediamanager/app-state/catalog';
import { listMemberCaption, useMediaList, usePlaylistEditor, type ListProps, type PlaylistEditorProps } from '@mediamanager/app-state/playlists';
import { useMessages } from '@mediamanager/i18n/react';
import { mediaHeading } from '@mediamanager/app-state/video';
import { FlashList } from '@shopify/flash-list';
import type { ReactNode } from 'react';
import { TVPlaylistSettings } from './TVPlaylistSettings';
import { TVPlaybackDevices } from './TVPlaybackDevices';
import { FormScroll } from './FormScroll';
import { Text } from './LocalizedText';
import { Pressable, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { LayeredModal } from './LocalizedModal';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { Action, ConfirmationActions, NavigationAction, PageFooter } from './Action';
import { styles, TVCardArtwork } from './TVCard';

function ListDialog({ back, children }: { back(): void; children: ReactNode }) {
  return <LayeredModal onRequestClose={back} transparent>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={[styles.modal, { width: '90%', height: '90%' }]}>
        {children}
      </TVFocusGuideView>
    </View>
  </LayeredModal>;
}

function PlaylistEditor(props: PlaylistEditorProps) {
  const state = usePlaylistEditor(props);
  return <ListDialog back={state.back}><TVPlaylistSettings state={state} /></ListDialog>;
}

export function TVPlaylists(props: ListProps) {
  const { route, account, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const mixing = state.mixNotice === 'library:loading';
  const footer = <View className="gap-3 p-3">
    {state.saving && !loading && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {!!problem && <Text accessibilityRole="alert" className="text-red-200 text-lg">{problem}</Text>}
    <PageFooter more={state.next != null} loading={loading && !mixing} disabled={props.busy || state.saving || mixing}
      error={error && t(error)} retryLabel={state.retryPage ? undefined : t('catalog:refresh')}
      preferred={!!error} load={state.more} retry={state.retry} />
  </View>;
  const selected = error ? -1 : directory && state.focus != null ? Math.min(state.focus, directory.entries.length - 1)
    : list?.entries.findIndex(row => row.index === state.focus) ?? -1;
  if (state.feed && state.photo) return <TVPhotoLightbox feed={state.feed} first={state.photo} close={state.closePhoto} />;
  if (state.editor) return <PlaylistEditor {...state.editor} />;
  return <ListDialog back={state.back}>
        {state.casting ? <View className="gap-4 flex-1">
          <View className="flex-row gap-4 items-center">
            <NavigationAction preferred press={state.back} />
            <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{t('library:cast')}</Text>
          </View>
          <FormScroll>
            <TVPlaybackDevices hub={props.devices} movie={state.casting} tracks={{}} resume={0}
              server={[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')} />
          </FormScroll>
        </View> : state.deletion ? <View className="gap-6 flex-1">
          <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{state.deleteLabel}</Text>
          <ScrollView contentContainerStyle={{ gap: 16 }}>
            <Text className="text-ink text-2xl">{state.deletion.title}</Text>
            <Text className="text-secondary text-lg">{[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')}</Text>
            <Text className="text-ink text-xl">{state.deleteHint}</Text>
            {state.deletion.paths?.map((path, index) => <Text key={index} className="text-secondary text-lg">{path}</Text>)}
          </ScrollView>
          <View className="flex-row gap-4">
            <ConfirmationActions label={t('common:delete')} cancel={state.back} confirm={state.confirmDeletion} busy={state.saving} />
          </View>
        </View> : state.duplicate ? <View className="gap-6 flex-1">
          <ScrollView contentContainerStyle={{ gap: 16 }}>
            <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{state.duplicateLabel}</Text>
            <Text className="text-ink text-2xl">{state.duplicate.title}</Text>
            <Text className="text-secondary text-lg">{route.title}</Text>
            <Text className="text-secondary text-lg">{[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')}</Text>
          </ScrollView>
          <View className="flex-row flex-wrap gap-4">
            <Action preferred label={t('common:cancel')} disabled={state.saving} press={state.back} />
            <Action label={t('catalog:skipDuplicates')} disabled={state.saving} press={() => state.resolveDuplicates('skip')} />
            <Action primary label={t('catalog:addAgain')} disabled={state.saving} press={() => state.resolveDuplicates('keep')} />
          </View>
        </View> : removing ? <View className="gap-6 justify-center flex-1">
          <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{mediaHeading(removing.card).text}</Text>
          <Text className="text-ink text-xl">{state.confirmRemoval}</Text>
          <View className="flex-row gap-4">
            <ConfirmationActions label={t('catalog:playlistRemove')} cancel={state.back} confirm={state.remove} />
          </View>
        </View> : <>
          <View className="flex-row gap-4 items-center">
            <NavigationAction preferred={!!saved || !error && selected < 0 && !state.creating} disabled={state.saving} press={state.back} />
            <View className="flex-1 gap-1">
              <Text accessibilityRole="header" className="text-ink text-3xl font-semibold" numberOfLines={2}>{state.title}</Text>
              <Text className="text-secondary text-lg">{[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')}</Text>
            </View>
            {state.startMix && <Action icon="music" label={t(mixing ? 'common:cancel' : 'library:instantMix')}
              disabled={!mixing && disabled} press={mixing ? state.cancelMix : state.startMix} />}
            {state.openSettings && <Action icon="settings" label={t('catalog:playlistSettings')}
              disabled={disabled} press={state.openSettings} />}
            {state.openDeletion && <Action iconOnly icon="trash" label={state.deleteLabel}
              disabled={disabled} press={state.openDeletion} />}
          </View>
          {saved ? <Text accessibilityLiveRegion="polite" className="text-ink text-xl">
            {state.savedLabel}{saved.title && '\n' + saved.title}
          </Text> :
            list ? <FlashList key={list.id} data={list.entries} keyExtractor={row => String(row.index)}
              initialScrollIndex={selected < 0 ? undefined : selected}
              ListHeaderComponent={<View className="gap-3">
                {state.mixNotice && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t(state.mixNotice)}</Text>}
                {state.settingsSaved && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t('catalog:playlistUpdated')}</Text>}
                {!!list.overview && <Text className="text-secondary text-lg">{list.overview}</Text>}
                {list.kind === 'playlist' && !list.editable && <Text className="text-secondary text-lg">{t('catalog:readOnlyList')}</Text>}
                {list.total != null && list.total > 0 && <Text className="text-secondary text-lg">{catalogCount(list.entries.length, t, list.total)}</Text>}
              </View>}
              ListEmptyComponent={list.next == null ? <Text className="text-secondary text-lg">{state.emptyLabel}</Text> : undefined}
              ListFooterComponent={footer}
              renderItem={({ item: member, index, target }) => {
                const { card } = member, { heading, text, subtitle, info, note } = listMemberCaption(member, t);
                const before = list.entries[index - 1], after = list.entries[index + 1];
                const hint = [subtitle, info, note].filter(Boolean).join(' · ');
                return <View className="flex-row items-center gap-4 p-3">
                  <Pressable onPress={() => state.activate(member)} disabled={state.selectDisabled || state.unavailable(card)}
                    focusable={target === 'Cell' && !state.unavailable(card)} hasTVPreferredFocus={selected === index}
                    accessibilityLabel={[text, info, note].filter(Boolean).join(' · ')} accessibilityRole="button"
                    style={({ focused }) => [{ padding: 8, flex: 1, flexDirection: 'row', alignItems: 'center', gap: 16 }, focused && styles.focused]}>
                    <Text className="text-secondary text-lg">{member.index + 1}</Text>
                    <TVCardArtwork card={card} shape="landscape" width={96} ratio={16 / 9} />
                    <View className="flex-1">
                      <Text className="text-ink text-xl" numberOfLines={2}>{heading}</Text>
                      {!!hint && <Text className="text-secondary text-lg">{hint}</Text>}
                    </View>
                  </Pressable>
                  {state.canPlayVideo(card) && <Action iconOnly icon="play" label={[t('library:playFromHere'), member.index + 1, text].join(' · ')}
                    disabled={disabled} focusable={target === 'Cell'} press={() => state.playVideo(member)} />}
                  {state.canCast(card) && <Action iconOnly icon="tv" label={[t('library:cast'), member.index + 1, text].join(' · ')}
                    disabled={disabled} focusable={target === 'Cell'} press={() => state.castFrom(member)} />}
                  {member.canMove && <>
                    <Action label={t('library:moveUp')} disabled={disabled || !before} focusable={target === 'Cell'}
                      press={() => before && state.move(member, before.index)} />
                    <Action label={t('library:moveDown')} disabled={disabled || !after} focusable={target === 'Cell'}
                      press={() => after && state.move(member, after.index)} />
                  </>}
                  {member.canRemove && <Action label={state.collection ? state.removeLabel : t('catalog:playlistRemove')} disabled={disabled} focusable={target === 'Cell'}
                    press={() => state.confirm(member)} />}
                </View>;
              }} /> :
              <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 16, padding: 10 }}>
                {route.itemIds && <>
                  <Text className="text-ink text-xl">{route.title}</Text>
                  {state.showForm ? <View className="gap-4">
                    <TextInput className="bg-stage text-ink text-xl rounded-lg px-4 py-2" value={state.name} autoFocus={state.creating}
                      placeholder={state.nameLabel} accessibilityLabel={state.nameLabel}
                      onChangeText={state.rename} editable={!state.saving} onSubmitEditing={state.create} />
                    {state.metadataToggle && <Action toggle label={state.metadataToggle.label} disabled={disabled}
                      checked={state.metadataToggle.checked} press={() => state.metadataToggle?.onChange(!state.metadataToggle.checked)} />}
                    <Action primary label={t('catalog:playlistAddNew')} disabled={disabled || !state.name.trim()} press={state.create} />
                  </View> : !!directory?.entries.length && <Action icon="plus" label={state.createLabel}
                    disabled={disabled} press={state.beginCreate} />}
                </>}
                {directory?.entries.map((card, index) => <Action key={card.id} label={card.title} preferred={selected === index} icon={route.itemIds ? 'plus' : 'library'}
                  disabled={state.selectDisabled} press={() => state.choose(card)} />)}
                {!route.itemIds && directory && !directory.entries.length && !directory.next &&
                  <Text className="text-secondary text-lg">{t(state.collection ? 'catalog:noCollections' : 'catalog:playlistNone')}</Text>}
                {footer}
              </ScrollView>}
        </>}
  </ListDialog>;
}
