import { useChannelTagPicker, type ChannelTagFilter } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import { useRef, useState } from 'react';
import { ScrollView, TVFocusGuideView, View } from 'react-native';
import { Action, BrowseSearch, RetryNotice, actionListContent } from './Action';
import { Modal, type FocusButton } from './LocalizedModal';
import { Text } from './LocalizedText';

export function ChannelTags({ filter }: { filter: ChannelTagFilter }) {
  const t = useMessages(), [open, show] = useState(false);
  const trigger = useRef<FocusButton>(null);
  const close = () => show(false);
  const title = t('library:channelTags');
  return <>
    <Action ref={trigger} label={title} icon="filter"
      description={filter.selected.map(tag => tag.name).join(' · ') || undefined} press={() => show(true)} />
    <Modal transparent visible={open} onRequestClose={close} returnFocus={trigger}>
      {open && <Picker filter={filter} close={close} />}
    </Modal>
  </>;
}

function Picker({ filter, close }: { filter: ChannelTagFilter; close(): void }) {
  const t = useMessages(), picker = useChannelTagPicker(filter);
  return <View className="flex-1 justify-center items-center bg-black/70">
    <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
      style={{ maxHeight: '85%', width: '65%', backgroundColor: '#141416', padding: 24, borderRadius: 16, gap: 12 }}>
      <Text accessibilityRole="header" className="text-white text-2xl">{t('library:channelTags')}</Text>
      <BrowseSearch label={t('library:search')} draft={picker.text} change={picker.setText}
        search={picker.search} query={picker.query} />
      {picker.draft.length > 0 && <View className="flex-row items-center gap-3">
        <Text className="flex-1 text-white text-lg" numberOfLines={2}>{picker.draft.map(tag => tag.name).join(' · ')}</Text>
        <Action label={t('catalog:clearSelection')} press={picker.clear} />
      </View>}
      {picker.loading ? <Text className="text-white text-lg">{t('library:loading')}</Text>
        : picker.error ? <RetryNotice error={t(picker.error)} loading={false} retry={picker.retry} />
          : !picker.entries.length ? <Text className="text-white text-lg">{t(picker.query ? 'home:noResults' : 'library:noChannelTags')}</Text>
            : <ScrollView key={JSON.stringify([picker.query, picker.entries[0]!.id])}
              style={{ flexShrink: 1 }} contentContainerStyle={actionListContent}>
              {picker.entries.map((tag, index) => <Action key={tag.id} option multiple label={tag.name}
                preferred={index === 0} checked={picker.has(tag.id)} press={() => picker.toggle(tag)} />)}
            </ScrollView>}
      <View className="flex-row flex-wrap gap-3">
        {picker.previous && <Action iconOnly icon="chevron-left" label={t('library:previousPage')}
          disabled={picker.loading} press={picker.previous} />}
        {picker.next && <Action iconOnly icon="chevron-right" label={t('library:nextPage')} press={picker.next} />}
        <Action label={t('common:cancel')} press={close} />
        <Action label={t('common:apply')} primary press={() => { picker.save(); close(); }} />
      </View>
    </TVFocusGuideView>
  </View>;
}
