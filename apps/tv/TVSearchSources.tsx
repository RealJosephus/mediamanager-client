import { accountChoices } from '@mediamanager/app-state/accounts';
import { localSearchId, type SearchGroup, type useSearchScope } from '@mediamanager/app-state/search-scope';
import { useMessages } from '@mediamanager/i18n/react';
import { useState } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, TextInput, TVFocusGuideView } from 'react-native';
import { Modal } from './LocalizedModal';
import { Action, PanelHeading, actionListContent } from './Action';
import { createLibraryDeviceId } from './library';

export function TVSearchSources({ scope }: { scope: ReturnType<typeof useSearchScope> }) {
  const t = useMessages(), [open, show] = useState(false), [draft, edit] = useState<SearchGroup>();
  const [failed, fail] = useState(false), [busy, saving] = useState(false);
  const choices = [...accountChoices(scope.searchable).map(({ value, label }) => ({ id: value, name: label })),
    { id: localSearchId, name: t('home:cache') }];
  const close = () => { if (!busy) { if (draft) edit(undefined); else show(false); } };
  async function write(work: () => Promise<void>) {
    saving(true); fail(false);
    try { await work(); edit(undefined); } catch { fail(true); } finally { saving(false); }
  }
  return <>
    <ScrollView horizontal style={{ maxHeight: 76 }} contentContainerStyle={actionListContent}>
      {scope.groups.map(group => <Action key={group.id} multiple checked={scope.checked.includes(group.id)}
        label={group.name || t(group.id === 'local' ? 'home:cache' : group.id === 'online' ? 'catalog:onlineVideo' : 'catalog:allLibraries')}
        press={() => scope.toggle(group.id)} />)}
      <Action label={t('catalog:individualSources')} press={() => { fail(false); show(true); }} />
    </ScrollView>
    {open && <Modal visible onRequestClose={close}><TVFocusGuideView autoFocus className="flex-1 bg-canvas">
      <ScrollView contentContainerStyle={{ gap: 12, padding: 48 }}>
        {draft ? <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{t('catalog:editGroups')}</Text>
          : <PanelHeading title={t('catalog:searchScope')} overlay disabled={busy} close={close} />}
        {draft && <TextInput value={draft.name} onChangeText={name => edit({ ...draft, name })} maxLength={100}
          placeholder={t('library:groupName')} accessibilityLabel={t('library:groupName')} className="bg-stage text-ink p-4 text-xl" />}
        {choices.map(({ id, name }) => <Action key={id} label={name} overlay multiple disabled={busy}
          checked={(draft?.members ?? scope.selected).includes(id)} press={() => {
            if (!draft) scope.toggleSource(id);
            else edit({ ...draft, members: draft.members.includes(id) ? draft.members.filter(key => key !== id) : [...draft.members, id] });
          }} />)}
        {draft ? <>
          <Action label={t('home:save')} overlay disabled={busy || !draft.members.length || !draft.name.trim()} press={() => void write(() => scope.save(draft))} />
          {scope.custom.some(group => group.id === draft.id) && <Action label={t('catalog:removeGroup')} overlay disabled={busy} press={() => void write(() => scope.remove(draft.id))} />}
        </> : <>
          {!!Object.keys(scope.overrides).length && <Action label={t('catalog:followGroups')} overlay press={scope.resetOverrides} />}
          {scope.custom.map(group => <Action key={group.id} label={group.name} icon="settings" overlay press={() =>
            edit({ ...group, members: group.members.filter(id => choices.some(c => c.id === id)) })} />)}
          <Action label={t('catalog:createGroup')} overlay press={() => edit({ id: 'group-' + createLibraryDeviceId(), name: '', members: [] })} />
        </>}
        {(failed || scope.failed) && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('common:preferenceError')}</Text>}
        {draft && <Action label={t('common:cancel')} overlay disabled={busy} press={close} />}
      </ScrollView></TVFocusGuideView></Modal>}
  </>;
}
