import { accountChoices } from '@mediamanager/app-state/accounts';
import { useVideoPreferences, deviceVideoOptions } from '@mediamanager/app-state/video';
import type { AccountHome, LibraryHome } from '@mediamanager/app-state/home';
import { segmentActions, segmentFields, displayMenus, displayToggles, durationFields, durationOptions, fixedReorder, moved, useHomeEditor, viewChanges } from '@mediamanager/app-state/home-editor';
import type { usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceDisplaySettings, SourceHomeBlock, SourceHomeEditor, SourceLibraryView } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Modal } from './modal';
import { Icon } from './icon';
import { CatalogTabs } from './catalog-rail';
import { IconButton, LibraryHeading } from './library-heading';
import { MediaImage } from './media-image';
import { ChoiceMenu, MultiChoiceMenu, SettingSwitch } from './selection-controls';
import type { openLibrarySource } from './library-source';

export type HomeSettingsPanel = 'sections' | 'libraries' | 'display';
type Props = { home: LibraryHome; source: ReturnType<typeof openLibrarySource>;
  hero: ReturnType<typeof usePreference<'hero_enabled'>>; initialSlotId?: string; initialPanel?: HomeSettingsPanel; close(): void };
type Editor = ReturnType<typeof useHomeEditor>;
type Panel = HomeSettingsPanel;

export function HomeSettings(props: Props) {
  const { home, source, hero, close } = props, t = useMessages();
  const local = useVideoPreferences(source, false);
  const [selected, select] = useState(() => props.initialSlotId && home.accounts.some(item => item.slot.slotId === props.initialSlotId)
    ? props.initialSlotId : home.template!.slot.slotId);
  const account = home.accounts.find(item => item.slot.slotId === selected) ?? home.template!;
  const [panel, setPanel] = useState<Panel>(props.initialPanel ?? 'sections');
  const [dirty, setDirty] = useState(false), [discard, setDiscard] = useState<() => void>();
  const controller = useHomeEditor(source.home, home, account);
  const { error, editor, saving, saved } = controller;
  function change(action: () => void) {
    if (saving) return;
    if (dirty) setDiscard(() => action);
    else action();
  }
  const preferences = <>
    <div className="home-general">
      {home.accounts.length > 1 && <ChoiceMenu<string> label={t('home:server')} value={account.slot.slotId} disabled={saving}
        choices={accountChoices(home.accounts.map(row => row.slot))}
        onChange={id => change(() => { controller.dirty(); select(id); })} />}
      <SettingSwitch label={t('home:hero')} checked={hero.value === 'true'} onChange={value => hero.update(value ? 'true' : 'false')} />
    </div>
    {(hero.failed || home.sourceBadges.failed || home.orders.movies.failed || home.orders.series.failed ||
      deviceVideoOptions.some(name => local[name].failed)) && <p role="alert">{t('common:preferenceError')}</p>}
    {panel === 'display' && <div className="home-local-settings">
      {(['movies', 'series'] as const).map(category => home.views.some(({ view }) => view.kind === category) &&
        <ChoiceMenu<'release' | 'date-added'> key={category} label={t(category === 'movies' ? 'home:movieOrder' : 'home:episodeOrder')}
          value={home.orders[category].value} onChange={home.orders[category].update}
          choices={[{ value: 'release', label: t(category === 'movies' ? 'catalog:movieDate' : 'catalog:airDate') },
            { value: 'date-added', label: t('catalog:date-added') }]} />)}
      <SettingSwitch label={t(matchMedia('(any-hover: hover)').matches ? 'home:sourceBadges' : 'home:focusedSourceBadges')} checked={home.sourceBadges.value === 'true'}
        onChange={value => home.sourceBadges.update(value ? 'true' : 'false')} />
      {deviceVideoOptions.map(name => <SettingSwitch key={name} label={t(`library:${name}` as const)}
        checked={local[name].value === 'true'} onChange={value => local[name].update(value ? 'true' : 'false')} />)}
    </div>}
    {error && <div role="alert">{t(error === 'configuration-changed' ? 'home:changed' : error === 'unauthorized' ? 'library:expired'
      : error === 'forbidden' ? 'catalog:noPermission' : 'library:requestError')}
      <button className="secondary" onClick={() => change(error === 'configuration-changed' ? home.refresh : controller.retry)}>{t('catalog:refresh')}</button>
    </div>}
  </>;
  return <Modal title={t('home:customize')} hideTitle className="home-settings" onCancel={() => change(close)}>
    <LibraryHeading dialog title={t('home:customize')} action={{ disabled: saving, run: () => change(close) }}>
      {saved && <span role="status"><Icon name="check" size={16} />{t('home:saved')}</span>}
    </LibraryHeading>
    <CatalogTabs selected={panel} label={t('home:customize')}>
      {(['sections', 'libraries', 'display'] as const).map(key => <button key={key} aria-pressed={key === panel} disabled={saving}
        onClick={() => { if (key !== panel) change(() => { controller.dirty(); setPanel(key); }); }}>
        {t(key === 'sections' ? 'catalog:sections' : key === 'libraries' ? 'home:libraries' : 'home:display')}</button>)}
    </CatalogTabs>
    {editor ? <EditorPanel key={[account.slot.slotId, editor.revision, panel].join('/')} controller={controller} account={account}
      editor={editor} panel={panel} dirty={dirty} setDirty={value => { setDirty(value); if (value) controller.dirty(); }}>
      {preferences}
    </EditorPanel> : <div className="home-settings-body">
      {preferences}
      {!error && <p role="status">{t('library:loading')}</p>}
    </div>}
    {discard && <Modal title={t('catalog:discard')} alert onCancel={() => setDiscard(undefined)}>
      <button className="secondary" onClick={() => setDiscard(undefined)}>{t('common:cancel')}</button>
      <button className="primary" onClick={() => { setDirty(false); setDiscard(undefined); discard(); }}>{t('catalog:discardChanges')}</button>
    </Modal>}
  </Modal>;
}

function Reorder({ index, count, name, move }: { index: number; count: number; name: string; move(to: number): void }) {
  const t = useMessages();
  return <div className="editor-order" role="group" aria-label={name}>
    <IconButton label={t('library:moveUp')} icon="up" disabled={!index} onClick={() => move(index - 1)} />
    <IconButton label={t('library:moveDown')} icon="down" disabled={index === count - 1} onClick={() => move(index + 1)} />
  </div>;
}

function EditorPanel({ editor, panel, controller, account, dirty, setDirty, children }: {
  editor: SourceHomeEditor; panel: Panel; controller: Editor; account: AccountHome; dirty: boolean; setDirty(value: boolean): void; children: ReactNode;
}) {
  const t = useMessages();
  const [blocks, replace] = useState(editor.blocks), [block, configure] = useState<SourceHomeBlock>();
  const [remove, confirm] = useState<SourceHomeBlock>();
  const [views, update] = useState(editor.views), [settings, patch] = useState<Partial<SourceDisplaySettings>>({});
  const fixed = account.model.home.format === 'fixed';
  const list = useRef<HTMLFieldSetElement>(null);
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
  function reorder(from: number, to: number) {
    if (panel === 'sections' && !fixed) {
      void save({ action: 'move', id: blocks[from]!.id, index: to });
      return;
    }
    if (list.current?.querySelector('.editor-order button:is(:focus-visible, [data-gamepad] :focus)')) {
      follow.current = { index: to, direction: to > from ? 1 : 0 };
    }
    if (panel === 'libraries') update(moved(views, from, to));
    else replace(fixedReorder(blocks, from, to));
    setDirty(true);
  }
  async function save(change: Parameters<Editor['save']>[0]) {
    if (await controller.save(change)) setDirty(false);
  }
  function changeView(value: SourceLibraryView) {
    update(views.map(view => view.id === value.id ? value : view)); setDirty(true);
  }
  const fields = <fieldset className="home-editor" ref={list} disabled={controller.saving}>
    {panel === 'libraries' ? <>
      {views.map((view, index) => <div key={view.id} className="home-library-row">
        <details>
          <summary className="home-library-summary">
            <span className="home-library-cover"><MediaImage variant="micro" lazy src={view.thumbUrl ?? view.posterUrl}
              fallback={<Icon name="library" size={20} />} /></span>
            <bdi>{view.name}</bdi>
            <Icon name="chevron-right" size={16} />
          </summary>
          {view.canSetLanding && view.tabs.length > 1 && <ChoiceMenu label={t('catalog:landing')} value={view.defaultLandingTab}
            choices={view.tabs.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
            onChange={defaultLandingTab => changeView({ ...view, defaultLandingTab })} />}
          {view.canHide && <SettingSwitch label={t('catalog:hidden')} checked={!!view.hidden} onChange={hidden => changeView({ ...view, hidden })} />}
          {view.canGroup && <SettingSwitch label={t('catalog:grouped')} checked={!!view.grouped} onChange={grouped => changeView({ ...view, grouped })} />}
          <SettingSwitch label={t('catalog:excludeFromHome')} checked={view.excludeFromHome} onChange={excludeFromHome => changeView({ ...view, excludeFromHome })} />
        </details>
        {views.length > 1 && <Reorder index={index} name={view.name} count={views.length} move={to => reorder(index, to)} />}
      </div>)}
    </> : panel === 'display' ?
      <DisplaySettings values={{ ...account.model.settings, ...settings }} change={value => { patch({ ...settings, ...value }); setDirty(true); }} />
    : <>
      {editor.readOnly && <p role="status">{t('catalog:readonly')}</p>}
      <fieldset disabled={editor.readOnly || !!block}>
        {blocks.map((row, i) => <div key={row.id} className="editor-row">
          {fixed ? <ChoiceMenu<SourceHomeBlock['value']> label={String(i + 1)} value={row.value}
            choices={[...row.value === 'unknown' ? ['unknown' as const] : [], ...editor.choices].map(value => ({ value,
              label: t(`home:${value}` as const) + (value === 'default' && row.defaultValue ? ' · ' + t(`home:${row.defaultValue}` as const) : '') }))}
            onChange={value => { replace(blocks.map(item => item.id === row.id ? { ...item, value } : item)); setDirty(true); }} /> :
            <bdi>{row.title || t(`home:${row.value}` as const)}</bdi>}
          <Reorder index={i} name={row.title || t(`home:${row.value === 'default' && row.defaultValue ? row.defaultValue : row.value}` as const)}
            count={blocks.length} move={to => reorder(i, to)} />
          {!fixed && <>
            {row.value !== 'unknown' && editor.choices.some(item => item === row.value) &&
              <IconButton label={t('catalog:editSection')} icon="edit" size={18} onClick={() => configure(row)} />}
            <IconButton label={t('catalog:delete')} icon="trash" size={18} onClick={() => confirm(row)} />
          </>}
        </div>)}
        {!fixed && <button className="secondary" onClick={() => configure({ id: '', value: 'libraries' })}>{t('catalog:newSection')}</button>}
      </fieldset>
      {block && <BlockSettings editor={editor} block={block} change={value => { configure(value); setDirty(true); }}
        cancel={() => { configure(undefined); setDirty(false); }} submit={() => void save({ action: 'save', block })} />}
      {remove && <Modal title={t('catalog:delete')} alert onCancel={() => confirm(undefined)}>
        <p dir="auto">{remove.title || t(`home:${remove.value}` as const)}</p>
        {editor.resetsWhenEmpty && blocks.length === 1 && <p>{t('catalog:lastSection')}</p>}
        <button className="secondary" onClick={() => confirm(undefined)}>{t('common:cancel')}</button>
        <button className="primary" onClick={() => { confirm(undefined); void save({ action: 'delete', id: remove.id }); }}>{t('catalog:delete')}</button>
      </Modal>}
    </>}
  </fieldset>;
  return <>
    <div className="home-settings-body">{children}{fields}</div>
    {(panel !== 'sections' || fixed) && <footer>
      <button className="primary" disabled={!dirty || controller.saving || (panel === 'sections' && editor.readOnly)}
        onClick={() => void save(panel === 'sections' ? { action: 'replace', values: blocks.map(row => row.value) }
          : panel === 'display' ? { settings } : viewChanges(editor.views, views))}>{t('home:save')}</button>
    </footer>}
  </>;
}

function BlockSettings({ editor, block, change, cancel, submit }: { editor: SourceHomeEditor; block: SourceHomeBlock;
  change(value: SourceHomeBlock): void; cancel(): void; submit(): void }) {
  const t = useMessages(), parent = block.value === 'collection' || block.value === 'playlist';
  const views = editor.views.map(view => ({ label: view.name, value: view.id }));
  return <div className="block-settings">
    <ChoiceMenu label={t('catalog:kind')} value={block.value} choices={editor.choices.map(value => ({ value, label: t(`home:${value}` as const) }))}
      onChange={value => change({ ...block, value, parentId: undefined })} />
    <label>{t('catalog:name')}<input value={block.title ?? ''} onChange={event => change({ ...block, title: event.target.value })} /></label>
    {parent ? <label>{t('catalog:parentId')}<input value={block.parentId ?? ''} onChange={event => change({ ...block, parentId: event.target.value })} /></label> :
      <ChoiceMenu<string> label={t('catalog:parent')} choices={[{ label: t('catalog:all'), value: '' }, ...views]} value={block.parentId ?? ''}
        onChange={value => change({ ...block, parentId: value || undefined })} />}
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

export function DisplaySettings({ values, change }: { values: SourceDisplaySettings; change(value: Partial<SourceDisplaySettings>): void }) {
  const t = useMessages();
  return <>
    {displayToggles.map(name => typeof values[name] === 'boolean' &&
        <SettingSwitch key={name} label={t(`catalog:${name}` as const)} checked={!!values[name]} onChange={value => change({ [name]: value })} />)}
    {(['audioLanguage', 'subtitleLanguage'] as const).map(name => values[name] !== undefined && <label key={name}>{t(`catalog:${name}` as const)}
      <input value={values[name]} onChange={event => change({ [name]: event.target.value })} /></label>)}
    {values.segmentStorage && <h3>{t(values.segmentStorage === 'account' ? 'catalog:accountSegments' : 'catalog:deviceSegments')}</h3>}
    {segmentFields.map(name => values[name] && <ChoiceMenu<string> key={name} label={t(`catalog:${name}` as const)} value={values[name]}
      choices={segmentActions.map(value => ({ value, label: t(`catalog:${value}` as const) }))} onChange={value => change({ [name]: value })} />)}
    {durationFields.map(name => values[name] !== undefined &&
      <ChoiceMenu<number> key={name} label={t(`catalog:${name}` as const)} value={values[name]}
        choices={durationOptions(name, values[name]!).map(value => ({ value, label: String(value) }))} onChange={value => change({ [name]: value })} />)}
    {(['seriesDisplay', 'guideChannelStyle', 'guideOrder', 'subtitleMode'] as const).map(name => {
      return values[name] !== undefined && <ChoiceMenu<string> key={name} label={t(`catalog:${name}` as const)}
        value={values[name]} choices={displayMenus[name].map(value => ({ value, label: t(value === 'image' ? 'catalog:logo' :
          value === 'name' ? 'catalog:channelName' : `catalog:${value}` as const) }))} onChange={value => change({ [name]: value })} />;
    })}
  </>;
}
