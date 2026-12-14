import { newLibraryId } from '@mediamanager/app-state/library';
import { localSearchId, workspaceSearchId, type SearchGroup, type useSearchScope } from '@mediamanager/app-state/search-scope';
import { useMessages } from '@mediamanager/i18n/react';
import { useState } from 'react';
import { Icon } from './icon';
import { Modal } from './modal';
import { MultiChoiceMenu } from './selection-controls';

export interface LocalSearchItem { key: string; title: string; group: 'songs' | 'books' | 'photos' | 'videos'; open(): void }
export function searchChoices(scope: ReturnType<typeof useSearchScope>, localLabel?: string) {
  return [
    ...scope.searchable.map(slot => ({ value: slot.slotId, label: [slot.serverName, slot.username].filter(Boolean).join(' · ') })),
    ...scope.sites.map(item => ({ value: workspaceSearchId(item.id), label: item.name })),
    ...(localLabel ? [{ value: localSearchId, label: localLabel }] : []),
  ];
}
export function SearchSources({ scope, local }: { scope: ReturnType<typeof useSearchScope>; local: boolean }) {
  const t = useMessages(), [editing, edit] = useState(false), [draft, setDraft] = useState<SearchGroup>();
  const [busy, saving] = useState(false), [error, fail] = useState(false);
  const choices = searchChoices(scope, local ? t('catalog:localFiles') : undefined);
  const name = (g: SearchGroup) => g.name || t(g.id === 'libraries' ? 'catalog:allLibraries' : g.id === 'online' ? 'catalog:onlineVideo' : 'catalog:localFiles');
  async function change(work: () => Promise<void>) {
    saving(true); fail(false);
    try { await work(); setDraft(undefined); } catch { fail(true); } finally { saving(false); }
  }
  return <div className="search-sources">
    <div role="group" aria-label={t('catalog:searchScope')} className="scope-chips">
      {scope.groups.map(group => {
        const checked = scope.checked.includes(group.id), count = group.members.filter(id => scope.selected.includes(id)).length;
        return <button key={group.id} aria-pressed={checked} data-partial={checked && count !== group.members.length || undefined}
          onClick={() => scope.toggle(group.id)}><Icon name={checked ? count === group.members.length ? 'check' : 'minus' : 'plus'} size={16} />
          <bdi>{name(group)}</bdi><small>{count}/{group.members.length}</small></button>;
      })}
      {!!choices.length && <MultiChoiceMenu label={t('catalog:individualSources')} value={scope.selected} choices={choices} onChange={values => {
        for (const { value } of choices) if (values.includes(value) !== scope.selected.includes(value)) scope.toggleSource(value);
      }} />}
      {Object.keys(scope.overrides).length > 0 && <button onClick={scope.resetOverrides}>{t('catalog:followGroups')}</button>}
      <button onClick={() => { edit(true); fail(false); }}><Icon name="settings" size={16} />{t('catalog:editGroups')}</button>
    </div>
    {scope.failed && <p role="alert">{t('common:preferenceError')} <button onClick={() => void scope.reload()}>{t('common:retry')}</button></p>}
    {editing && <Modal title={t('catalog:editGroups')} onCancel={() => { if (!busy) { edit(false); setDraft(undefined); } }}>
      {draft ? <form className="search-group-editor" onSubmit={event => { event.preventDefault(); void change(() => scope.save(draft)); }}>
        <label>{t('library:groupName')}<input autoFocus maxLength={100} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <MultiChoiceMenu label={t('library:sources')} choices={choices} value={draft.members} onChange={members => setDraft({ ...draft, members: [...members] })} />
        <button className="primary" disabled={busy || !draft.name.trim() || !draft.members.length}>{t('home:save')}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setDraft(undefined)}>{t('common:cancel')}</button>
      </form> : <div className="search-group-editor">
        {scope.custom.map(group => <div key={group.id}><button className="secondary" disabled={busy} onClick={() =>
          setDraft({ ...group, members: group.members.filter(id => choices.some(c => c.value === id)) })}><bdi>{group.name}</bdi></button>
          <button className="secondary" disabled={busy} onClick={() => void change(() => scope.remove(group.id))}>{t('catalog:removeGroup')}</button></div>)}
        <button className="primary" disabled={busy || !choices.length} onClick={() => setDraft({ id: 'group-' + newLibraryId(), name: '', members: [] })}>{t('catalog:createGroup')}</button>
        <button className="secondary" onClick={() => edit(false)}>{t('common:close')}</button>
      </div>}
      {error && <p role="alert">{t('library:requestError')}</p>}
    </Modal>}
  </div>;
}
