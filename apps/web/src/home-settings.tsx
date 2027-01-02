import { accountChoices } from '@mediamanager/app-state/accounts';
import type { AccountHome, LibraryHome } from '@mediamanager/app-state/home';
import { changeSectionKind, homeConditions, homeLookups, homeSorts, useHomeCandidates, type HomeCandidateProps,
  deviceDisplayOptions, segmentActions, segmentFields, displayMenus, displayToggles, durationFields, durationOptions,
  fixedChoices, languageRanking, useHomeDraft, useHomeEditor, useLanguageMenus, type HomeSettingsPanel } from '@mediamanager/app-state/home-editor';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceDisplaySettings, SourceHomeBlock, SourceHomeEditor } from '@mediamanager/plugin-sdk';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Confirmation, DiscardChanges, Modal } from './modal';
import { InlineError, LoadButton, RetryNotice } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { Icon } from './icon';
import { CatalogTabs } from './catalog-rail';
import { IconButton } from './library-heading';
import { MediaImage } from './media-image';
import { ChoiceMenu, MultiChoiceMenu, SettingSwitch } from './selection-controls';
import type { openLibrarySource } from './library-source';

export type { HomeSettingsPanel };
type Props = { home: LibraryHome; source: ReturnType<typeof openLibrarySource>;
  initialSlotId?: string; initialPanel?: HomeSettingsPanel; close(): void };
type Editor = ReturnType<typeof useHomeEditor>;
type Panel = HomeSettingsPanel;

function SavedStatus() {
  const t = useMessages();
  return <span className="home-saved" role="status"><Icon name="check" size={16} />{t('home:saved')}</span>;
}

export function DeviceDisplaySwitches({ home, failed, children }: { home: LibraryHome; failed?: boolean; children?: ReactNode }) {
  const t = useMessages(), options = deviceDisplayOptions(home, matchMedia('(any-hover: hover)').matches);
  return <>
    {options.map(({ label, setting }) => <SettingSwitch key={label} label={t(label)} checked={setting.value === 'true'}
      onChange={next => setting.update(next ? 'true' : 'false')} />)}
    {children}
    {(failed || options.some(({ setting }) => setting.failed)) && <p role="alert">{t('common:preferenceError')}</p>}
  </>;
}

export function HomeSettings(props: Props) {
  const { home, source, close } = props, t = useMessages();
  const [selected, select] = useState(() => props.initialSlotId && home.accounts.some(item => item.slot.slotId === props.initialSlotId)
    ? props.initialSlotId : home.template!.slot.slotId);
  const account = home.accounts.find(item => item.slot.slotId === selected) ?? home.template!;
  const [panel, setPanel] = useState<Panel>(props.initialPanel ?? 'sections');
  const [discard, setDiscard] = useState<() => void>();
  const controller = useHomeEditor(source.home, home, account, panel);
  const { error, editor, saving, saved, saveFailed } = controller;
  const activeTab = useRef<HTMLButtonElement>(null), recovery = useRef<HTMLButtonElement>(null);
  const position = useRef<{ panel: Panel; slot: string; top: number; expanded: Set<string>;
    editing?: string; sectionIds: Set<string> } | undefined>(undefined);
  useLayoutEffect(() => {
    if (error && recovery.current) focusAndReveal(recovery.current);
  }, [error]);
  // Both a successful write and a conflict reload replace the whole scroll container.
  useLayoutEffect(() => {
    const tab = activeTab.current, dialog = tab?.closest('dialog');
    const body = dialog?.querySelector<HTMLElement>('.home-settings-body');
    if (!tab || !dialog || !body || !editor) return;
    if (saving) {
      const open = body.querySelectorAll<HTMLDetailsElement>('details[open][data-library]');
      position.current = { panel, slot: account.slot.slotId, top: body.scrollTop, expanded: new Set([...open].map(row => row.dataset.library!)),
        editing: body.querySelector<HTMLElement>('.block-settings')?.dataset.editing, sectionIds: new Set(editor.blocks.map(row => row.id)) };
      return;
    }
    if (error) return;
    const previous = position.current;
    position.current = undefined;
    if (saveFailed || !previous || previous.panel !== panel || previous.slot !== account.slot.slotId) return;
    for (const row of body.querySelectorAll<HTMLDetailsElement>('details[data-library]')) {
      if (previous.expanded.has(row.dataset.library!)) row.open = true;
    }
    body.scrollTop = previous.top;
    if (previous.editing !== undefined) {
      const index = editor.blocks.findIndex(row => previous.editing ? row.id === previous.editing : !previous.sectionIds.has(row.id));
      const control = body.querySelectorAll('.editor-row')[index]?.querySelector<HTMLButtonElement>(':scope > button:enabled');
      if (control) { focusAndReveal(control); return; }
    }
    const doc = dialog.ownerDocument;
    if (doc.activeElement === doc.body || doc.activeElement === dialog) tab.focus({ preventScroll: true });
  }, [account.slot.slotId, editor, error, panel, saveFailed, saving]);
  function change(action: () => void) {
    controller.leave(action, proceed => setDiscard(() => proceed));
  }
  const preferences = <>
    {home.accounts.length > 1 && <div className="home-general">
      <ChoiceMenu<string> label={t('home:server')} value={account.slot.slotId} disabled={saving}
        choices={accountChoices(home.accounts.map(row => row.slot))}
        onChange={id => change(() => select(id))} />
    </div>}
    {panel === 'display' && <section className="mm-settings-card home-local-settings">
      <h3>{t('home:deviceAutosave')}</h3>
      <DeviceDisplaySwitches home={home} failed={home.orders.movies.failed || home.orders.series.failed} />
      {(['movies', 'series'] as const).map(category => home.views.some(({ view }) => view.kind === category) &&
        <ChoiceMenu<'release' | 'date-added'> key={category} label={t(category === 'movies' ? 'home:movieOrder' : 'home:episodeOrder')}
          value={home.orders[category].value} onChange={home.orders[category].update}
          choices={[{ value: 'release', label: t(category === 'movies' ? 'catalog:movieDate' : 'catalog:airDate') },
            { value: 'date-added', label: t('catalog:date-added') }]} />)}
    </section>}
    {error && <RetryNotice ref={recovery} message={t(error)} retry={() => change(controller.refresh)}
      actionLabel={t('catalog:refresh')} />}
  </>;
  return <Modal title={t('home:customize')} className="home-settings" onCancel={() => change(close)}
    navigation={{ icon: 'back', disabled: saving, actions: !controller.showSave && saved && <SavedStatus /> }}>
    <CatalogTabs selected={panel} label={t('home:customize')}>
      {(['sections', 'libraries', 'display'] as const).map(key => <button key={key} ref={key === panel ? activeTab : undefined}
        aria-pressed={key === panel} disabled={saving}
        onClick={() => { if (key !== panel) change(() => setPanel(key)); }}>
        {t(key === 'sections' ? 'catalog:sections' : key === 'libraries' ? 'home:libraries' : 'home:display')}</button>)}
    </CatalogTabs>
    {editor ? <EditorPanel key={[account.slot.slotId, editor.revision, panel].join('/')} controller={controller} account={account}
      editor={editor} panel={panel}>
      {preferences}
    </EditorPanel> : <div className="home-settings-body">
      {preferences}
      {!error && <p role="status">{t('library:loading')}</p>}
    </div>}
    {discard && <DiscardChanges onCancel={() => setDiscard(undefined)}
      discard={() => { setDiscard(undefined); discard(); }} />}
  </Modal>;
}

function Reorder({ index, count, name, move, canMove }: {
  index: number; count: number; name: string; move(to: number): void; canMove?(index: number, to: number): boolean;
}) {
  const t = useMessages();
  return <div className="editor-order" role="group" aria-label={name}>
    <IconButton label={t('library:moveUp')} icon="up" disabled={!index || canMove?.(index, index - 1) === false} onClick={() => move(index - 1)} />
    <IconButton label={t('library:moveDown')} icon="down" disabled={index === count - 1 || canMove?.(index, index + 1) === false} onClick={() => move(index + 1)} />
  </div>;
}

function EditorPanel({ editor, panel, controller, account, children }: {
  editor: SourceHomeEditor; panel: Panel; controller: Editor; account: AccountHome; children: ReactNode;
}) {
  const t = useMessages();
  const { fixed, blocks, block, views, groups, changeGroup, values, display, nextUpDays, canSubmit, configure, reorder, submit, canMoveSection, changeView, chooseSection, editBlock, cancelBlock }
    = useHomeDraft(panel, editor, account, controller);
  const { save, saveFailed, saving } = controller;
  const failureId = useId();
  const [remove, confirm] = useState<SourceHomeBlock>();
  const list = useRef<HTMLFieldSetElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  function edit(row: SourceHomeBlock) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    configure(row);
  }
  useLayoutEffect(() => {
    const target = block ? list.current?.querySelector<HTMLElement>('.block-settings .choice-trigger') : opener.current;
    if (target?.isConnected && !target.matches(':disabled')) focusAndReveal(target);
    if (!block) opener.current = null;
  }, [!!block]);
  const follow = useRef<{ index: number; direction: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const target = follow.current;
    follow.current = undefined;
    if (!target) return;
    const controls = list.current?.querySelectorAll<HTMLElement>('.editor-order')[target.index];
    const button = controls?.querySelectorAll('button')[target.direction];
    // At the end of the list, another Enter shouldn't silently reverse the move.
    const row = controls?.parentElement?.querySelector<HTMLElement>('summary, .choice-trigger');
    (button?.disabled ? row : button)?.focus();
  }, [blocks, views]);
  function moveRow(from: number, to: number) {
    if (list.current?.querySelector('.editor-order button:is(:focus-visible, [data-gamepad] :focus)')) {
      follow.current = { index: to, direction: to > from ? 1 : 0 };
    }
    reorder(from, to);
  }
  const fields = <fieldset className="home-editor" ref={list} disabled={controller.saving}>
    {panel === 'libraries' ? <>
      {views.map((view, index) => <div key={view.id} className="home-library-row">
        <details data-library={view.id}>
          <summary className="home-library-summary">
            <span className="home-library-cover"><MediaImage variant="micro" lazy src={view.thumbUrl ?? view.posterUrl}
              fallback={<Icon name="library" size={20} />} /></span>
            <bdi>{view.name}</bdi>
            <Icon name="chevron-right" size={16} />
          </summary>
          {view.canSetLanding && view.tabs.length > 1 && <ChoiceMenu label={t('catalog:landing')} value={view.defaultLandingTab}
            choices={view.tabs.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
            onChange={defaultLandingTab => changeView({ ...view, defaultLandingTab })} />}
          {view.canHide && <SettingSwitch disabled={editor.libraryOrganizationReadOnly} label={t('catalog:hidden')} checked={!!view.hidden} onChange={hidden => changeView({ ...view, hidden })} />}
          <SettingSwitch disabled={editor.libraryOrganizationReadOnly} label={t('catalog:excludeFromHome')} checked={view.excludeFromHome} onChange={excludeFromHome => changeView({ ...view, excludeFromHome })} />
        </details>
        {!editor.libraryOrganizationReadOnly && views.length > 1 && <Reorder index={index} name={view.name} count={views.length} move={to => moveRow(index, to)} />}
      </div>)}
      {groups.length > 0 && <fieldset className="home-editor" disabled={editor.libraryOrganizationReadOnly}>
        <legend>{t('catalog:grouped')}</legend>
        {groups.map(group => <SettingSwitch key={group.id} label={group.name} checked={group.grouped}
          onChange={value => changeGroup(group.id, value)} />)}
      </fieldset>}
    </> : panel === 'display' ?
      <DisplaySettings values={values} readOnly={editor.readOnlySettings} languages={editor.trackLanguages} subtitleModes={editor.subtitleModes} change={display} nextUpDays={nextUpDays} />
    : <>
      {editor.readOnly && <p role="status">{t('catalog:readonly')}</p>}
      <fieldset disabled={editor.readOnly || !!block}>
        {blocks.map((row, i) => <div key={row.id} className="editor-row">
          {fixed ? <ChoiceMenu<SourceHomeBlock['value']> label={String(i + 1)} value={row.value}
            choices={fixedChoices(row, editor.choices).map(value => ({ value,
              label: t(`home:${value}` as const) + (value === 'default' && row.defaultValue ? ' · ' + t(`home:${row.defaultValue}` as const) : '') }))}
            onChange={value => chooseSection(row.id, value)} /> :
            <bdi>{row.title || t(`home:${row.value}` as const)}</bdi>}
          <Reorder index={i} name={row.title || t(`home:${row.value === 'default' && row.defaultValue ? row.defaultValue : row.value}` as const)}
            count={blocks.length} canMove={canMoveSection} move={to => moveRow(i, to)} />
          {!fixed && <>
            {row.value !== 'unknown' && editor.choices.some(item => item === row.value) &&
              <IconButton label={t('catalog:editSection')} icon="edit" size={18} onClick={() => edit(row)} />}
            <IconButton label={t('catalog:delete')} icon="trash" size={18} onClick={() => confirm(row)} />
          </>}
        </div>)}
        {!fixed && <button className="secondary" onClick={() => edit({ id: '', value: 'libraries' })}>{t('catalog:newSection')}</button>}
      </fieldset>
      {block && <BlockSettings editor={editor} block={block} change={editBlock} candidates={controller.candidates}
        cancel={cancelBlock} submit={() => void save({ action: 'save', block })} />}
      {remove && <Confirmation title={t('catalog:delete')} onCancel={() => confirm(undefined)}
        action={{ label: t('catalog:delete'), danger: true, run: () => { confirm(undefined); void save({ action: 'delete', id: remove.id }); } }}>
        <p dir="auto">{remove.title || t(`home:${remove.value}` as const)}</p>
        {editor.resetsWhenEmpty && blocks.length === 1 && <p>{t('catalog:lastSection')}</p>}
      </Confirmation>}
    </>}
  </fieldset>;
  return <>
    <div className="home-settings-body">{children}{fields}</div>
    {controller.showSave && <footer>
      {saveFailed && <InlineError id={failureId}>{t('home:saveFailed')}</InlineError>}
      {controller.saved ? <SavedStatus /> : <LoadButton primary pending={saving} disabled={!canSubmit}
        compactIcon={saveFailed ? 'reload' : undefined} describedBy={saveFailed ? failureId : undefined}
        label={t(saveFailed ? 'common:retry' : 'home:save')} load={submit} />}
    </footer>}
  </>;
}

function HomeCandidates(props: HomeCandidateProps) {
  const t = useMessages(), state = useHomeCandidates(props), panel = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const summary = state.names.map((name, i) => name || t('home:savedChoice') + ' ' + (i + 1)).join(', ');
  return <div className="section-candidates" onKeyDown={event => {
    if (state.open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault(); event.stopPropagation(); state.toggle(); trigger.current?.focus();
    }
  }}>
    <button className="secondary" type="button" ref={trigger} aria-expanded={state.open} aria-controls={state.open ? panel : undefined}
      onClick={state.toggle}>{props.label} · <bdi>{summary || t(props.multiple ? 'catalog:any' : 'common:choose')}</bdi></button>
    {state.open && <fieldset id={panel}>
      <legend>{props.label}</legend>
      <input type="search" aria-label={t('library:search')} placeholder={t('catalog:searchPrompt')} value={state.search}
        onChange={event => state.filter(event.target.value)} />
      {props.multiple && props.selected.map((value, i) => !state.entries.some(row => row.value === value) &&
        <button key={value} type="button" className="secondary" aria-pressed onClick={() => state.remove(value)}>
          <bdi>{state.names[i] || t('home:savedChoice') + ' ' + (i + 1)}</bdi><Icon name="close" size={16} /></button>)}
      <div className="section-results" aria-busy={state.pending}>
        {state.entries.map(row => <button key={row.value} type="button" className="secondary"
          aria-pressed={props.selected.includes(row.value)} onClick={() => {
            state.pick(row); if (!props.multiple) trigger.current?.focus();
          }}><bdi>{row.label}</bdi>{props.selected.includes(row.value) && <Icon name="check" size={16} />}</button>)}
      </div>
      {state.failed ? <RetryNotice message={t('library:requestError')} retry={state.retry} /> :
        state.pending ? <p role="status">{t('library:loading')}</p> : state.more ?
          <button type="button" className="secondary" onClick={state.next}>{t('home:more')}</button> :
          !state.entries.length && <p role="status">{t('home:noResults')}</p>}
      <button type="button" className="secondary" onClick={() => { state.toggle(); trigger.current?.focus(); }}>{t('common:done')}</button>
    </fieldset>}
  </div>;
}

function BlockSettings({ editor, block, change, cancel, submit, candidates }: { editor: SourceHomeEditor; block: SourceHomeBlock;
  candidates: HomeCandidateProps['load'];
  change(value: SourceHomeBlock): void; cancel(): void; submit(): void }) {
  const t = useMessages(), parent = block.value === 'collection' || block.value === 'playlist';
  const views = editor.views.map(view => ({ label: view.name, value: view.id }));
  const lookups = homeLookups(editor, block, candidates, change, t), options = block.value === 'items' && editor.criteria;
  const query = block.criteria ?? {};
  const patch = (values: NonNullable<SourceHomeBlock['criteria']>) => change({ ...block, criteria: { ...query, ...values } });
  return <div className="block-settings" data-editing={block.id}>
    <ChoiceMenu label={t('catalog:kind')} value={block.value} choices={editor.choices.map(value => ({ value, label: t(`home:${value}` as const) }))}
      onChange={value => change(changeSectionKind(block, value))} />
    <label>{t('catalog:name')}<input value={block.title ?? ''} onChange={event => change({ ...block, title: event.target.value })} /></label>
    {parent ? !lookups.length && <label>{t('catalog:parentId')}<input value={block.parentId ?? ''} onChange={event => change({ ...block, parentId: event.target.value })} /></label> :
      (!editor.libraryParents || block.value !== 'unknown' && editor.libraryParents.includes(block.value)) &&
      <ChoiceMenu<string> label={t('catalog:parent')} choices={[{ label: t('catalog:all'), value: '' }, ...views]} value={block.parentId ?? ''}
        onChange={value => change({ ...block, parentId: value || undefined })} />}
    {options && <fieldset className="section-criteria">
      <legend>{t('catalog:filter')}</legend>
      {!!options.types.length && <MultiChoiceMenu label={t('home:mediaKinds')} value={query.types ?? []}
        choices={options.types.map(value => ({ value, label: t(`catalog:${value}` as const) }))} onChange={types => patch({ types })} />}
      {!!options.libraries.length && <MultiChoiceMenu label={t('home:libraryKinds')} value={query.libraries ?? []}
        choices={options.libraries.map(value => ({ value, label: t(`catalog:${value}` as const) }))} onChange={libraries => patch({ libraries })} />}
      {homeConditions(options, t).map(({ key, label, choices }) => <ChoiceMenu key={key} label={label}
        value={query[key] == null ? '' : String(query[key])} choices={choices}
        onChange={value => patch({ [key]: value ? value === 'true' : undefined })} />)}
      {!!options.sorts.length && <ChoiceMenu label={t('catalog:sort')} choices={homeSorts(options, t)} value={query.sort ?? ''}
        onChange={sort => patch({ sort: sort || undefined, descending: !!sort && sort !== 'random' && query.descending })} />}
      {query.sort && query.sort !== 'random' && <SettingSwitch label={t('catalog:descending')} checked={!!query.descending}
        onChange={descending => patch({ descending })} />}
    </fieldset>}
    {lookups.map(input => <HomeCandidates key={input.group} {...input} />)}
    <ChoiceMenu label={t('catalog:view')} value={block.viewType === 'spotlight' || block.viewType === 'list' || block.viewType === 'buttons' ? block.viewType : 'poster-cards'}
      choices={(['poster-cards', 'spotlight', 'buttons', 'list'] as const).map(value => ({ value, label: t(value === 'poster-cards' ? 'catalog:cards' : `catalog:${value}` as const) }))}
      onChange={viewType => change({ ...block, viewType })} />
    <ChoiceMenu label={t('catalog:image')} value={block.imagePreference ?? 'auto'}
      choices={(['auto', 'primary', 'thumb'] as const).map(value => ({ value, label: t(value === 'auto' ? 'common:automatic' : `catalog:${value}` as const) }))}
      onChange={imagePreference => change({ ...block, imagePreference })} />
    <ChoiceMenu label={t('catalog:direction')} value={block.direction ?? 'auto'}
      choices={(['auto', 'horizontal', 'vertical'] as const).map(value => ({ value, label: t(value === 'auto' ? 'common:automatic' : `catalog:${value}` as const) }))}
      onChange={direction => change({ ...block, direction })} />
    <ChoiceMenu label={t('catalog:display')} value={block.display ?? 'always'}
      choices={(['always', 'television', 'standard'] as const).map(value => ({ value, label: t(`catalog:${value}` as const) }))}
      onChange={display => change({ ...block, display })} />
    {views.length > 0 && <MultiChoiceMenu<string> label={t('catalog:exclude')} choices={views} value={block.excludedLibraries ?? []}
      onChange={excludedLibraries => change({ ...block, excludedLibraries })} />}
    {block.value === 'resume-video' && <SettingSwitch label={t('catalog:includeNextUp')} checked={block.includeNextUp ?? true}
      onChange={includeNextUp => change({ ...block, includeNextUp })} />}
    <button className="secondary" onClick={cancel}>{t('common:cancel')}</button>
    <button className="primary" disabled={parent && !block.parentId?.trim()} onClick={submit}>{t('home:save')}</button>
  </div>;
}

export function DisplaySettings({ values, change, languages, subtitleModes, nextUpDays, readOnly }: { values: SourceDisplaySettings; languages?: SourceHomeEditor['trackLanguages'];
  readOnly?: SourceHomeEditor['readOnlySettings'];
  subtitleModes?: SourceHomeEditor['subtitleModes'];
  nextUpDays: ReturnType<typeof useHomeDraft>['nextUpDays'];
  change(value: Partial<SourceDisplaySettings>): void }) {
  const t = useMessages();
  const menus = useLanguageMenus(languages, t('contracts:choice_AnyLanguage'));
  const daysError = useId();
  return <>
    <section className="mm-settings-card">
      <h3>{t('home:profile')}</h3>
      {displayToggles.map(name => typeof values[name] === 'boolean' &&
        <SettingSwitch key={name} disabled={readOnly?.includes(name)} label={t(`catalog:${name}` as const)} checked={!!values[name]} onChange={value => change({ [name]: value })} />)}
      {(['audioLanguage', 'subtitleLanguage'] as const).map(name => {
        const menu = menus[name], value = values[name], label = t(`catalog:${name}` as const);
        if (value === undefined) return null;
        const ranking = languageRanking(values, name);
        if (menu && ranking) return <div key={name} role="group" aria-label={label} className="track-language-order">
          <MultiChoiceMenu<string> disabled={readOnly?.includes(name)} label={label} value={ranking.selected} choices={menu.options}
            placeholder={t('contracts:choice_AnyLanguage')} searchKeywords={row => menu.keywords.get(row.value) ?? ''}
            onChange={next => change(ranking.choose(next))} />
          {ranking.selected.length > 0 && <ol>{ranking.selected.map((code, index) => {
            const title = menu.labels.get(code) ?? code;
            return <li key={code}><div className="editor-row"><bdi>{title}</bdi>
              {!readOnly?.includes(name) && ranking.selected.length > 1 && <Reorder name={title} index={index} count={ranking.selected.length}
                move={to => change(ranking.move(index, to))} />}</div></li>;
          })}</ol>}
        </div>;
        return menu ? <ChoiceMenu<string> key={name} disabled={readOnly?.includes(name)} label={label} value={value} choices={menu.choices}
          searchKeywords={row => menu.keywords.get(row.value) ?? ''} onChange={code => change({ [name]: code })} />
          : <label key={name}>{label}<input disabled={readOnly?.includes(name)} value={value} onChange={event => change({ [name]: event.target.value })} /></label>;
      })}
      {durationFields.map(name => values[name] !== undefined &&
        <ChoiceMenu<number> key={name} disabled={readOnly?.includes(name)} label={t(`catalog:${name}` as const)} value={values[name]}
          choices={durationOptions(name, values[name]!).map(value => ({ value, label: String(value) }))} onChange={value => change({ [name]: value })} />)}
      {(['seriesDisplay', 'guideChannelStyle', 'guideOrder', 'subtitleMode'] as const).map(name => {
        return values[name] !== undefined && <ChoiceMenu<string> key={name} disabled={readOnly?.includes(name)} label={t(`catalog:${name}` as const)}
          value={values[name]} choices={(name === 'subtitleMode' && subtitleModes || displayMenus[name]).map(value => ({ value, label: t(value === 'image' ? 'catalog:logo' :
            value === 'name' ? 'catalog:channelName' : `catalog:${value}` as const) }))} onChange={value => change({ [name]: value })} />;
      })}
    </section>
    {(nextUpDays || values.enableRewatching !== undefined) && <section className="mm-settings-card">
      <h3>{t('catalog:deviceNextUp')}</h3>
      {values.enableRewatching !== undefined && <SettingSwitch disabled={readOnly?.includes('enableRewatching')} label={t('catalog:enableRewatching')} checked={values.enableRewatching}
        onChange={enableRewatching => change({ enableRewatching })} />}
      {nextUpDays && <label>{t('catalog:maxDaysForNextUp')}
        <input type="number" disabled={readOnly?.includes('maxDaysForNextUp')} inputMode="numeric" min={0} max={1000} step={1} required value={nextUpDays.value}
          aria-invalid={nextUpDays.invalid} aria-describedby={nextUpDays.invalid ? daysError : undefined}
          onChange={event => nextUpDays.change(event.target.value)} />
      </label>}
      {nextUpDays?.invalid && <InlineError id={daysError}>{t('catalog:nextUpDaysRange')}</InlineError>}
    </section>}
    {segmentFields.some(name => values[name]) && <section className="mm-settings-card">
      {values.segmentStorage && <h3>{t(values.segmentStorage === 'account' ? 'catalog:accountSegments' : 'catalog:deviceSegments')}</h3>}
      {segmentFields.map(name => values[name] && <ChoiceMenu<string> key={name} disabled={readOnly?.includes(name)} label={t(`catalog:${name}` as const)} value={values[name]}
        choices={segmentActions.map(value => ({ value, label: t(`catalog:${value}` as const) }))} onChange={value => change({ [name]: value })} />)}
    </section>}
  </>;
}
