import { accountChoices } from '@mediamanager/app-state/accounts';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { searchTypeSelection } from '@mediamanager/app-state/catalog';
import { moveAlongRow, revealRailItem, useButtonRail } from './catalog-rail';
import { newLibraryId } from '@mediamanager/app-state/library';
import { localSearchId, workspaceSearchId, type SearchGroup, type useSearchScope } from '@mediamanager/app-state/search-scope';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from './icon';
import { SourceSummary } from './source-summary';
import { Confirmation, DiscardChanges, Modal } from './modal';
import { AnchoredPopover, choiceSummary, MultiChoiceMenu } from './selection-controls';

export interface LocalSearchItem {
  key: string; title: string; group: 'songs' | 'books' | 'photos' | 'videos';
  file?: File;
  open(): void;
}

type FilterChoice<T extends string> = { value: T; label: string; slot?: ConnectionSlot; index?: number };

function SearchFilter<T extends string>({ title, trigger, choices, initial, defaults, active, manage, columns = 1, onApply, onClose }: {
  title: string; trigger: RefObject<HTMLButtonElement | null>; choices: FilterChoice<T>[];
  initial: readonly T[]; defaults?: readonly T[]; active?: FilterChoice<T>; columns?: 1 | 2;
  manage?: { create: boolean; editing: boolean; open(): void };
  onApply(values: T[]): void; onClose(): void;
}) {
  const t = useMessages(), [draft, setDraft] = useState(initial);
  const values = choices.map(option => option.value);
  const selected = values.filter(value => draft.includes(value));
  const groupAction = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useLayoutEffect(() => {
    if (manage?.editing) returning.current = true;
    else if (returning.current) {
      returning.current = false;
      groupAction.current?.focus();
    }
  }, [manage?.editing]);
  return <AnchoredPopover title={title} trigger={trigger} align="end" centerCompact choiceGrid className="search-filter"
    width={352} maxHeight={536} onClose={onClose} visible={!manage?.editing}
    headerAction={<bdi dir="ltr" aria-live="polite">{selected.length} / {values.length}</bdi>}
    footer={<>
      <button type="button" className="secondary" onClick={onClose}>{t('common:cancel')}</button>
      <button type="button" className="primary" disabled={!selected.length} onClick={() => {
        onApply(selected); onClose();
      }}>{t('common:apply')}</button>
    </>}>
    <div className="scope-filter-actions">
      <button type="button" onClick={() => setDraft(values)}>{t('catalog:selectAll')}</button>
      <button type="button" onClick={() => setDraft([])}>{t('catalog:clearSelection')}</button>
      {defaults && <button type="button" title={manage && defaults.length ? t('catalog:followGroups') : undefined}
        onClick={() => setDraft(defaults.length ? defaults : values)}>{t('catalog:default')}</button>}
    </div>
    <div className="search-filter-options" data-columns={choices.length === 1 ? 1 : columns}>
      {choices.map(({ value, label, slot, index }) => {
        const checked = draft.includes(value);
        return <button key={value} type="button" role="checkbox" aria-checked={checked} aria-label={label}
          onClick={() => setDraft(checked ? draft.filter(item => item !== value) : [...draft, value])}>
          <span className="search-check">{checked && <Icon name="check" size={14} />}</span>
          {slot ? <SourceSummary slot={slot} index={index} /> : <bdi>{label}</bdi>}
        </button>;
      })}
    </div>
    {manage && <div className="search-filter-tools">
      {active && choices.length > 1 && <button className="mm-scope-item" type="button" onClick={() => setDraft([active.value])}>
        <Icon name="library" size={16} /><bdi>{t('catalog:currentOnly', { name: active.label })}</bdi>
      </button>}
      <button className="mm-scope-item" type="button" ref={groupAction} onClick={manage.open}>
        <Icon name={manage.create ? 'plus' : 'settings'} size={16} />{t(manage.create ? 'catalog:createGroup' : 'catalog:editGroups')}
      </button>
    </div>}
  </AnchoredPopover>;
}

export function SearchTypeFilter({ trigger, groups, selection, onChange }: {
  trigger: RefObject<HTMLButtonElement | null>;
  groups: SourceSearchGroup[]; selection: ReturnType<typeof searchTypeSelection>; onChange(value: readonly SourceSearchGroup[]): void;
}) {
  const t = useMessages(), [open, show] = useState(false);
  const { included: selected, filtered, defaults } = selection;
  const single = selected.length === 1 ? t(`catalog:${selected[0]!}` as const) : undefined;
  const count = selected.length + '/' + groups.length;
  const label = t('player:mediaType');
  return <>
    <button className="search-type-trigger" ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open}
      data-single={!!single || undefined} data-filtered={filtered || undefined}
      title={single ?? label} aria-label={[label, single, count].filter(Boolean).join(' ')} onClick={() => show(true)}>
      <Icon name="filter" size={17} /><span>{single ?? label}</span>
      <bdi dir="ltr">{count}</bdi>
    </button>
    {open && <SearchFilter title={label} trigger={trigger} columns={2} initial={selected} onClose={() => show(false)}
      choices={groups.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
      defaults={defaults} onApply={values => onChange(selection.apply(values))} />}
  </>;
}

export function searchChoices(scope: ReturnType<typeof useSearchScope>, slots: readonly ConnectionSlot[], localLabel?: string): FilterChoice<string>[] {
  return [
    ...accountChoices(scope.searchable).map((choice, i) => ({
      ...choice, slot: scope.searchable[i], index: scope.searchable.length > 1 ? slots.findIndex(slot => slot.slotId === choice.value) : undefined,
    })),
    ...scope.sites.map(item => ({ value: workspaceSearchId(item.id), label: item.name })),
    ...(localLabel ? [{ value: localSearchId, label: localLabel }] : []),
  ];
}
export function newSearchGroup(): SearchGroup {
  return { id: 'group-' + newLibraryId(), name: '', members: [] };
}

type GroupProps = { scope: ReturnType<typeof useSearchScope>; choices: FilterChoice<string>[] };

export function SearchGroupEditor({ initial, scope, choices, close }: GroupProps & {
  initial: SearchGroup; close(): void;
}) {
  const t = useMessages(), input = useRef<HTMLInputElement>(null);
  const [original] = useState(() => ({ ...initial, members: initial.members.filter(id => choices.some(c => c.value === id)) }));
  const [draft, setDraft] = useState(original);
  const changed = draft.name.trim() !== original.name.trim() || draft.members.length !== original.members.length ||
    draft.members.some(id => !original.members.includes(id));
  const [busy, saving] = useState(false), [error, fail] = useState(false);
  const [discard, ask] = useState(false);
  const title = original.name ? t('fields:editEntry', { key: original.name }) : t('catalog:createGroup');
  const disabled = busy || !changed || !draft.name.trim() || !draft.members.length;
  useLayoutEffect(() => { input.current?.focus(); }, []);
  function back() {
    if (busy) return;
    if (changed) ask(true);
    else close();
  }
  return <Modal title={title} navigation={{ icon: 'back', disabled: busy }} className="catalog-filter-modal search-group-modal"
    onCancel={back} dismissOnBackdrop={!busy && !changed}>
    <form className="catalog-filter-form" onSubmit={event => {
      event.preventDefault();
      if (disabled) return;
      saving(true); fail(false);
      void scope.save(draft).then(close, () => { fail(true); saving(false); });
    }}>
      <div className="catalog-filter-fields">
        <label className="catalog-filter-field">{t('catalog:name')}<input ref={input} autoComplete="off" maxLength={100} value={draft.name}
          disabled={busy} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <MultiChoiceMenu label={t('library:sources')} disabled={busy} choices={choices} value={draft.members}
          onChange={members => setDraft({ ...draft, members })}
          renderPanel={panel => <SearchFilter {...panel} title={t('library:sources')} choices={choices} initial={draft.members} />} />
        {error && <p role="alert">{t('common:preferenceError')}</p>}
      </div>
      <footer className="catalog-filter-footer">
        <button type="button" className="secondary" disabled={busy} onClick={back}>{t('common:cancel')}</button>
        <button className="primary" disabled={disabled}>{t('home:save')}</button>
      </footer>
    </form>
    {discard && <DiscardChanges onCancel={() => ask(false)} discard={close} />}
  </Modal>;
}

export function SearchGroupList({ scope, choices, edit, onEmpty }: GroupProps & {
  edit(group: SearchGroup): void; onEmpty(): void;
}) {
  const t = useMessages(), [removing, remove] = useState<SearchGroup>();
  const [busy, saving] = useState(false), [error, fail] = useState(false);
  const rows = useRef<HTMLDivElement>(null), removed = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (removing || removed.current === null) return;
    const index = removed.current;
    removed.current = null;
    const buttons = rows.current?.querySelectorAll<HTMLButtonElement>('.search-group-row > button:first-child');
    if (!buttons?.length) onEmpty();
    else buttons[Math.min(index, buttons.length - 1)]?.focus();
  }, [removing, onEmpty]);
  function close() { if (!busy) remove(undefined); }
  return <>
    {!!scope.custom.length && <div ref={rows} className="search-group-list">{scope.custom.map(group => {
      const { count, text } = choiceSummary(choices, group.members);
      const summary = text || t('catalog:selectSources');
      return <div key={group.id} className="search-group-row">
        <button type="button" title={group.name} aria-haspopup="dialog" aria-label={group.name} aria-description={summary}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); edit(group); }}>
          <span className="mm-scope-item-text">
            <bdi className="mm-scope-item-title">{group.name}</bdi>
            <bdi className="mm-scope-item-sub" title={summary}>{summary}</bdi>
          </span>
          {count && <bdi className="choice-count" dir="ltr">{count}</bdi>}
          <Icon name="edit" size={16} />
        </button>
        <button type="button" aria-haspopup="dialog" aria-label={t('catalog:removeGroup') + ' · ' + group.name} title={t('catalog:removeGroup')}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); fail(false); remove(group); }}><Icon name="trash" size={17} /></button>
      </div>;
    })}</div>}
    {removing && <Confirmation title={t('catalog:removeGroup')} busy={busy} onCancel={close} dismissOnBackdrop
      action={{ label: t('catalog:removeGroup'), danger: true, run: () => {
        saving(true); fail(false);
        const index = scope.custom.findIndex(group => group.id === removing.id);
        void scope.remove(removing.id).then(() => {
          removed.current = Math.max(0, index);
          remove(undefined);
        }, () => fail(true)).finally(() => saving(false));
      } }}>
      <bdi>{removing.name}</bdi>
      {error && <p role="alert">{t('common:preferenceError')}</p>}
    </Confirmation>}
  </>;
}

export function SearchSources({ trigger, scope, local, current, slots }: {
  trigger: RefObject<HTMLButtonElement | null>; scope: ReturnType<typeof useSearchScope>;
  local: boolean; current?: string; slots: readonly ConnectionSlot[];
}) {
  const t = useMessages(), [managing, manage] = useState(false), [draft, setDraft] = useState<SearchGroup>();
  const [open, show] = useState(false);
  const choices = searchChoices(scope, slots, local ? t('catalog:localFiles') : undefined);
  const active = choices.find(option => option.value === current);
  const chips = useButtonRail<HTMLDivElement>(choices.length ? scope.groups.length : 0);
  const selectedKey = JSON.stringify(scope.selected);
  useLayoutEffect(() => {
    const row = chips.current;
    if (!row || row.querySelector('button:focus-visible, [data-gamepad] button:focus')) return;
    const active = row.querySelectorAll('button[aria-pressed=true], button[aria-pressed=mixed]');
    if (active.length === 1) revealRailItem(row, active[0]!);
  }, [chips, selectedKey, scope.groups.length]);
  const total = scope.selected.length + '/' + choices.length;
  const name = (g: SearchGroup) => g.name || t(g.id === 'libraries' ? 'catalog:allLibraries' : g.id === 'online' ? 'catalog:onlineVideo' : 'catalog:localFiles');
  return <div className="search-sources">
    {!!choices.length && <div role="group" aria-label={t('catalog:searchScope')} className="scope-row">
      <div className="scope-chips rail-track" ref={chips} onKeyDown={moveAlongRow}>
        {scope.groups.map(group => {
          const count = group.members.filter(id => scope.selected.includes(id)).length;
          // Show direct inclusions in their built-in group without enabling overlapping custom groups.
          const direct = !group.name && !scope.checked.includes(group.id) && group.members.some(id => scope.overrides[id]);
          const checked = (scope.checked.includes(group.id) || direct) && count > 0;
          const partial = checked && count !== group.members.length;
          return <button key={group.id} aria-pressed={partial ? 'mixed' : checked} title={name(group)}
            onClick={() => {
              if (direct && !partial) scope.applySources(scope.selected.filter(id => !group.members.includes(id)));
              else scope.toggle(group.id);
            }}><Icon name={partial ? 'minus' : checked ? 'check' : 'plus'} size={15} />
            <bdi>{name(group)}</bdi>{partial && <small>{count}/{group.members.length}</small>}</button>;
        })}
      </div>
      <button className="scope-adjust" ref={trigger} aria-haspopup="dialog" aria-expanded={open}
        data-label={t('library:sources')}
        aria-label={t('catalog:individualSources') + ' ' + total} title={t('catalog:individualSources')} onClick={() => show(true)}>
        <Icon name="layers" size={17} /><bdi dir="ltr">{total}</bdi>
      </button>
    </div>}
    {open && <SearchFilter title={t('catalog:searchScope')} trigger={trigger} initial={scope.selected}
      choices={choices} active={active} defaults={scope.grouped} onApply={scope.applySources} onClose={() => show(false)}
      manage={{ create: !scope.custom.length, editing: managing || !!draft, open() {
        if (scope.custom.length) manage(true);
        else setDraft(newSearchGroup());
      } }} />}
    {scope.failed && <p role="alert">{t('common:preferenceError')} <button onClick={() => void scope.reload()}>{t('common:retry')}</button></p>}
    {managing && <Modal title={t('catalog:editGroups')} navigation={{ icon: 'back' }} className="catalog-filter-modal search-group-modal"
      onCancel={() => manage(false)} dismissOnBackdrop>
      <div className="catalog-filter-fields">
        <SearchGroupList scope={scope} choices={choices} edit={setDraft} onEmpty={() => manage(false)} />
        <button className="primary" aria-haspopup="dialog" disabled={!choices.length}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); setDraft(newSearchGroup()); }}>
          <Icon name="plus" size={16} />{t('catalog:createGroup')}
        </button>
      </div>
    </Modal>}
    {draft && <SearchGroupEditor initial={draft} scope={scope} choices={choices} close={() => setDraft(undefined)} />}
  </div>;
}
