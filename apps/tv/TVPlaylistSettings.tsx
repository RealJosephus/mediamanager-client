import { usePlaylistEditor, type PlaylistEditorProps } from '@mediamanager/app-state/playlists';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useImperativeHandle, type ComponentType, type Ref } from 'react';
import { TextInput, TVTextScrollView, View, type ScrollViewProps } from 'react-native';
import { Action, ConfirmationActions, NavigationAction, useFocusTarget } from './Action';
import { ChoiceResults } from './ChoiceResults';
import { Text } from './LocalizedText';

const Review = TVTextScrollView as unknown as ComponentType<Pick<ScrollViewProps, 'children' | 'style' | 'accessibilityLabel'>>;

export function TVPlaylistSettings({ back, ...props }: PlaylistEditorProps & { back: Ref<() => void> }) {
  const state = usePlaylistEditor(props), t = useMessages();
  const { settings, confirmation, busy, disabled, failed } = state;
  const [saveTarget, attachSave] = useFocusTarget();
  useImperativeHandle(back, () => state.back);
  if (confirmation) return <View className="flex-1 gap-4 justify-center">
    <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{confirmation.title}</Text>
    {!!confirmation.changes.length && <Review accessibilityLabel={confirmation.title} style={{ maxHeight: '65%' }}>
      {confirmation.changes.map((line, index) => <Text key={index} className="text-ink text-xl py-2">{line}</Text>)}
    </Review>}
    <View className="flex-row gap-4">
      <ConfirmationActions label={confirmation.label} cancel={state.back} confirm={confirmation.accept} />
    </View>
  </View>;
  return <View className="flex-1 gap-3">
    <View className="flex-row items-center gap-4">
      <NavigationAction preferred={!failed} press={state.back} disabled={busy && !!settings} />
      <Text accessibilityRole="header" className="text-ink text-3xl flex-1 font-semibold">{state.title}</Text>
      {!!settings && <Action ref={attachSave} primary label={t('home:save')} disabled={!state.valid} press={state.save} />}
    </View>
    {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {failed && <View className="flex-row gap-4 items-center">
      <Text accessibilityRole="alert" className="text-red-200 text-lg flex-1">{t(failed)}</Text>
      <Action preferred label={t('catalog:refresh')} press={state.retry} />
    </View>}
    {settings && <>
      <View className="flex-row gap-4 items-center">
        <Text className="text-secondary text-lg">{t('catalog:name')}</Text>
        <TextInput className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl flex-1"
          value={state.name} focusable={!disabled} editable={!disabled} onChangeText={state.rename}
          nextFocusUp={state.valid ? saveTarget : undefined} accessibilityLabel={t('catalog:name')} submitBehavior="blurAndSubmit" />
      </View>
      {/* Avoid entering the editable name when going up to review sharing with the remote. */}
      {state.published !== undefined && <Action toggle checked={state.published} disabled={disabled} nextFocusUp={state.valid ? saveTarget : undefined}
        label={t('catalog:playlistPublic')} description={t('catalog:playlistVisibilityHint')}
        press={() => state.publish(!state.published)} />}
      {!!settings.recipients?.length && <>
        <Text className="text-ink text-xl font-semibold">{t('catalog:playlistAccess')}</Text>
        <ChoiceResults label={t('catalog:playlistAccess')} panelHint={t('catalog:playlistAccessHint')}
          choices={state.results} searchKeywords={state.searchable ? row => row.id : undefined}>
          {(people, first) => <FlashList data={people} keyExtractor={row => row.id} keyboardShouldPersistTaps="handled"
            renderItem={({ item, target, index }) => <View className="flex-row flex-wrap gap-3 items-center p-3">
              <Text className="text-ink text-xl flex-1" numberOfLines={3}>{item.label}</Text>
              {item.choices.map((option, i) => <Action key={option.value} label={option.label}
                ref={target === 'Cell' && !index && !i ? first : undefined} focusable={target === 'Cell'}
                accessibilityLabel={item.label + ' · ' + option.label} checked={item.value === option.value}
                disabled={disabled} press={() => state.update(item.id, option.value)} />)}
            </View>} />}
        </ChoiceResults>
      </>}
    </>}
  </View>;
}
