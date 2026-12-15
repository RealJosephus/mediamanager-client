import { accountChoices, type SourceName } from '@mediamanager/app-state/accounts';
import { defaultSearchExclusions } from '@mediamanager/app-state/catalog';
import { moveAlongRow, useButtonRail } from './catalog-rail';
import { newLibraryId } from '@mediamanager/app-state/library';
import { localSearchId, workspaceSearchId, type SearchGroup, type useSearchScope } from '@mediamanager/app-state/search-scope';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { useRef, useState, type RefObject } from 'react';
import { Icon } from './icon';
import { Modal } from './modal';
import { AnchoredPopover, MultiChoiceMenu } from './selection-controls';

export interface LocalSearchItem {
  key: string; title: string; group: 'songs' | 'books' | 'photos' | 'videos';
  file?: File;
  open(): void;
}

type FilterChoice<T extends string> = { value: T; label: string; badge?: string };

function SearchFilter<T extends string>({ title, trigger, choices, initial, defaults, active, manage, onApply, onClose }: {
  title: string; trigger: RefObject<HTMLButtonElement | null>; choices: FilterChoice<T>[];
  initial: readonly T[]; defaults: readonly T[]; active?: FilterChoice<T>; manage?(): void;
  onApply(values: T[]): void; onClose(): void;
}) {
  const t = useMessages(), [draft, setDraft] = useState(initial);
  const values = choices.map(option => option.value);
  const selected = values.filter(value => draft.includes(value));
  return <AnchoredPopover title={title} trigger={trigger} align="end" centerCompact className="search-filter"
    width={352} maxHeight={536} onClose={onClose}
    header={<><span>{title}</span><bdi dir="ltr" aria-live="polite">{selected.length} / {values.length}</bdi></>}
    footer={<>
      <button type="button" className="secondary" onClick={onClose}>{t('common:cancel')}</button>
      <button type="button" className="primary" disabled={!selected.length} onClick={() => {
        onApply(selected); onClose();
      }}>{t('common:apply')}</button>
    </>}>
    <div className="scope-filter-actions">
      <button type="button" onClick={() => setDraft(values)}>{t('catalog:selectAll')}</button>
      <button type="button" onClick={() => setDraft([])}>{t('catalog:clearSelection')}</button>
      <button type="button" title={manage ? t('catalog:followGroups') : undefined}
        onClick={() => setDraft(defaults)}>{t('catalog:default')}</button>
    </div>
    <div className="search-filter-options" data-columns={manage || choices.length === 1 ? 1 : 2}>
      {choices.map(({ value, label, badge }) => {
        const checked = draft.includes(value);
        return <button key={value} type="button" role="checkbox" aria-checked={checked}
          onClick={() => setDraft(checked ? draft.filter(item => item !== value) : [...draft, value])}>
          <span className="search-check">{checked && <Icon name="check" size={14} />}</span>
          {badge && <bdi dir="ltr" className="source-number" aria-hidden="true">{badge}</bdi>}
          <bdi>{label}</bdi>
        </button>;
      })}
    </div>
    {manage && <div className="search-filter-tools">
      {active && choices.length > 1 && <button className="mm-scope-item" type="button" onClick={() => setDraft([active.value])}>
        <Icon name="library" size={16} /><bdi>{t('catalog:currentOnly', { name: active.label })}</bdi>
      </button>}
      <button className="mm-scope-item" type="button" onClick={manage}>
        <Icon name="settings" size={16} />{t('catalog:editGroups')}
      </button>
    </div>}
  </AnchoredPopover>;
}

export function SearchTypeFilter({ groups, excluded, onChange }: {
  groups: SourceSearchGroup[]; excluded: readonly SourceSearchGroup[]; onChange(value: SourceSearchGroup[]): void;
}) {
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null), [open, show] = useState(false);
  const selected = groups.filter(group => !excluded.includes(group));
  const count = selected.length + '/' + groups.length;
  const label = t('player:mediaType');
  return <>
    <button className="search-type-trigger" ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open}
      title={label} aria-label={label + ' ' + count} onClick={() => show(true)}>
      <Icon name="filter" size={17} /><span>{selected.length === 1 ? t(`catalog:${selected[0]!}` as const) : label}</span>
      <bdi dir="ltr">{count}</bdi>
    </button>
    {open && <SearchFilter title={label} trigger={trigger} initial={selected} onClose={() => show(false)}
      choices={groups.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
      defaults={groups.filter(group => !defaultSearchExclusions.includes(group))}
      onApply={values => onChange([...excluded.filter(group => !groups.includes(group)), ...groups.filter(group => !values.includes(group))])} />}
  </>;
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
  const chips = useButtonRail<HTMLDivElement>(choices.length ? scope.groups.length : 0);
  const total = scope.selected.length + '/' + choices.length;
  const name = (g: SearchGroup) => g.name || t(g.id === 'libraries' ? 'catalog:allLibraries' : g.id === 'online' ? 'catalog:onlineVideo' : 'catalog:localFiles');
  async function change(work: () => Promise<void>) {
    saving(true); fail(false);
    try { await work(); setDraft(undefined); } catch { fail(true); } finally { saving(false); }
  }
  return <div className="search-sources">
    {!!choices.length && <div role="group" aria-label={t('catalog:searchScope')} className="scope-row">
      <div className="scope-chips rail-track" ref={chips} onKeyDown={moveAlongRow}>
        {scope.groups.map(group => {
          const count = group.members.filter(id => scope.selected.includes(id)).length;
          const checked = scope.checked.includes(group.id) && count > 0;
          const partial = checked && count !== group.members.length;
          return <button key={group.id} aria-pressed={partial ? 'mixed' : checked} title={name(group)}
            onClick={() => scope.toggle(group.id)}><Icon name={partial ? 'minus' : checked ? 'check' : 'plus'} size={15} />
            <bdi>{name(group)}</bdi>{partial && <small>{count}/{group.members.length}</small>}</button>;
        })}
      </div>
      <button className="scope-adjust" ref={trigger} aria-haspopup="dialog" aria-expanded={open}
        data-label={t('library:sources')}
        aria-label={t('catalog:individualSources') + ' ' + total} title={t('catalog:individualSources')} onClick={() => show(true)}>
        <Icon name="sliders" size={16} /><bdi dir="ltr">{total}</bdi>
      </button>
    </div>}
    {open && <SearchFilter title={t('catalog:searchScope')} trigger={trigger} initial={scope.selected}
      choices={choices} active={active} defaults={scope.grouped} onApply={scope.applySources} onClose={() => show(false)}
      manage={() => { show(false); edit(true); fail(false); }} />}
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
