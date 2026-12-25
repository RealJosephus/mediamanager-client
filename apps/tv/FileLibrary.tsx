import { accountChoices } from '@mediamanager/app-state/accounts';
import type { FileNavigation } from '@mediamanager/app-state/files';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useState } from 'react';
import { View } from 'react-native';
import { Action, BrowseSearch, LibraryHeading } from './Action';
import { Modal } from './LocalizedModal';
import { Text } from './LocalizedText';
import { TVChoices } from './PluginFields';

type Insets = { paddingHorizontal: number; paddingVertical: number };

export function FileLibrary({ files, insets }: { files: FileNavigation; insets: Insets }) {
  const t = useMessages();
  const { directory, nested, slot, slots, error, busy, query, back, jump, refresh, position, rows } = files;
  const root = t('library:serverFiles');
  const accounts = accountChoices(slots, files.locale);
  const account = accounts.find(row => row.value === slot?.slotId)?.label;
  const [detail, showDetail] = useState<FileNavigation['rows'][number]>();
  const selected = rows.find(row => row === detail)?.entry;
  return <View className="flex-1 bg-canvas gap-3" style={insets}>
    <LibraryHeading title={nested ? directory!.trail.at(-1)! : root} back={back} preferred={!rows.length}>
      {nested && <Action label={root} icon="folder" press={() => jump(0)} />}
      <Action icon="reload" label={t('catalog:refresh')} disabled={busy} press={refresh} />
    </LibraryHeading>
    <View className="flex-row items-center gap-3">
      {slots.length > 1 && slot && <TVChoices disabled={false} label={t('library:activeSource')} selected={[slot.slotId]} choices={accounts}
        choose={id => files.select(id)} />}
      <Text className="flex-1 text-secondary text-lg" numberOfLines={1} ellipsizeMode="head">
        {[account, ...directory?.trail.slice(1) ?? []].join(' / ')}
      </Text>
      {directory && <Text className="text-secondary text-lg">{t('catalog:folderItems', { count: rows.length })}</Text>}
    </View>
    {directory && <BrowseSearch label={t('library:searchFolder')} draft={files.draft} change={files.setDraft}
      query={query} search={files.search} />}
    {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>}
    {error && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="flex-1 text-red-200 text-lg">{t(error)}</Text>
      <Action label={t('common:retry')} press={refresh} />
    </View>}
    <FlashList key={JSON.stringify([directory?.revision, query])} data={rows}
      keyExtractor={({ entry }) => entry.name} drawDistance={480} initialScrollIndex={rows.length ? position : undefined}
      ListEmptyComponent={busy || error || !query ? undefined : <Text className="text-secondary text-lg">{t('home:noResults')}</Text>}
      renderItem={({ item, target, index }) => {
        const { entry, matches } = item;
        const info = files.describe(entry);
        const description = [info, matches.length ? t('library:matchedFiles') + ' · ' + matches.join(' · ') : undefined]
          .filter(Boolean).join('\n');
        return <View className="m-1">
          <Action label={entry.name} icon={entry.kind === 'directory' ? 'folder' : entry.kind === 'file' ? 'file' : 'film'}
            description={description} option pending={busy} focusable={target === 'Cell'}
            preferred={target === 'Cell' && position === index}
            press={() => entry.kind === 'file' ? showDetail(item) : files.visit(item.index)} />
        </View>;
      }} />
    <Modal visible={!!selected} transparent onRequestClose={() => showDetail(undefined)}>
      {selected && <View className="flex-1 bg-canvas justify-center gap-4" style={insets}>
        <Text accessibilityRole="header" className="text-ink text-2xl">{selected.name}</Text>
        <Text className="text-secondary text-xl">{[account, ...directory?.trail.slice(1) ?? []].join(' / ')}</Text>
        <Text className="text-ink text-xl">{files.describe(selected)}</Text>
        {selected.size !== undefined && <Text className="text-secondary text-lg">{t('player:cacheSize', { size: selected.size.toLocaleString(files.locale) })}</Text>}
        <Action label={t('common:close')} preferred press={() => showDetail(undefined)} />
      </View>}
    </Modal>
  </View>;
}
