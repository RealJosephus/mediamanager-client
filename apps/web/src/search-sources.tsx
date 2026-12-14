import { accountChoices, type SourceName } from '@mediamanager/app-state/accounts';
import { newLibraryId } from '@mediamanager/app-state/library';
import { localSearchId, workspaceSearchId, type SearchGroup, type useSearchScope } from '@mediamanager/app-state/search-scope';
import { useMessages } from '@mediamanager/i18n/react';
import { useRef, useState } from 'react';
import { Icon } from './icon';
import { Modal } from './modal';
import { AnchoredPopover, MultiChoiceMenu, SettingSwitch } from './selection-controls';

export interface LocalSearchItem {
  key: string; title: string; group: 'songs' | 'books' | 'photos' | 'videos';
  file?: File;
  open(): void;
}
export function searchChoices(scope: ReturnType<typeof useSearchScope>, localLabel?: string) {
  return [
    ...accountChoices(scope.searchable),
    ...scope.sites.map(item => ({ value: workspaceSearchId(item.id), label: item.name })),
    ...(localLabel ? [{ value: localSearchId, label: localLabel }] : []),
  ];
}
export function SearchSources({ scope, local, current, sourceName }: { scope: ReturnType<typeof useSearchScope>; local: boolean; current?: string; sourceName?: SourceName }) {
  const t = useMessages(), [editing, edit] = useState(false), [draft, setDraft] = useState<SearchGroup>();
  const [open, show] = useState(false), trigger = useRef<HTMLButtonElement>(null);
  const [busy, saving] = useState(false), [error, fail] = useState(false);
  const choices = searchChoices(scope, local ? t('catalog:localFiles') : undefined).map(choice => {
    const slot = scope.searchable.find(candidate => candidate.slotId === choice.value);
    return { ...choice, badge: slot && scope.searchable.length > 1 ? sourceName?.(slot, 'badge') : undefined };
  });
  const active = choices.find(option => option.value === current);
  const full = scope.selected.length === choices.length;
  const total = scope.selected.length + '/' + choices.length;
  const name = (g: SearchGroup) => g.name || t(g.id === 'libraries' ? 'catalog:allLibraries' : g.id === 'online' ? 'catalog:onlineVideo' : 'catalog:localFiles');
  async function change(work: () => Promise<void>) {
    saving(true); fail(false);
    try { await work(); setDraft(undefined); } catch { fail(true); } finally { saving(false); }
  }
  return <div className="search-sources">
    {!!choices.length && <div role="group" aria-label={t('catalog:searchScope')} className="scope-row">
      <div className="scope-chips">
        {scope.groups.map(group => {
          const checked = scope.checked.includes(group.id), count = group.members.filter(id => scope.selected.includes(id)).length;
          const partial = checked && count !== group.members.length;
          return <button key={group.id} aria-pressed={partial ? 'mixed' : checked} title={name(group)}
            onClick={() => scope.toggle(group.id)}><Icon name={partial ? 'minus' : checked ? 'check' : 'plus'} size={15} />
            <bdi>{name(group)}</bdi>{partial && <small>{count}/{group.members.length}</small>}</button>;
        })}
      </div>
      <button className="scope-adjust" ref={trigger} aria-haspopup="dialog" aria-expanded={open}
        aria-label={t('catalog:individualSources') + ' ' + total} title={t('catalog:individualSources')} onClick={() => show(true)}>
        <Icon name="sliders" size={17} /><span>{total}</span>
      </button>
    </div>}
    {open && <AnchoredPopover title={t('catalog:searchScope') + ' · ' + total} trigger={trigger} align="end"
      width={368} maxHeight={564} onClose={() => show(false)}>
      <div className="scope-filter">
        <div className="scope-filter-actions">
          <button onClick={() => scope.selectGroups(!full)}>{t(full ? 'catalog:clearSelection' : 'catalog:selectAll')}</button>
          {Object.keys(scope.overrides).length > 0 && <button onClick={scope.resetOverrides}>{t('catalog:followGroups')}</button>}
        </div>
        {active && choices.length > 1 && <button className="mm-scope-item" onClick={() => scope.selectOnly(active.value)}>
          <Icon name="library" size={16} /><bdi>{t('catalog:currentOnly', { name: active.label })}</bdi>
        </button>}
        {choices.map(option => <SettingSwitch key={option.value} label={option.label} badge={option.badge}
          checked={scope.selected.includes(option.value)} onChange={() => scope.toggleSource(option.value)} />)}
        <button className="mm-scope-item" onClick={() => { show(false); edit(true); fail(false); }}>
          <Icon name="settings" size={16} />{t('catalog:editGroups')}</button>
      </div>
    </AnchoredPopover>}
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
      </div>}
      {error && <p role="alert">{t('library:requestError')}</p>}
    </Modal>}
  </div>;
}
