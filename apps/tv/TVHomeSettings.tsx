import { accountChoices } from '@mediamanager/app-state/accounts';
import { useVideoPreferences, deviceVideoOptions } from '@mediamanager/app-state/video';
import type { AccountHome, HomeClient, LibraryHome } from '@mediamanager/app-state/home';
import { segmentActions, segmentFields, displayMenus, displayToggles, durationFields, durationOptions, fixedReorder, moved,
  useHomeEditor, viewChanges } from '@mediamanager/app-state/home-editor';
import type { useLocalePreferences, usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceDisplaySettings, SourceHomeBlock, SourceHomeEditor, SourceLibraryView } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { Text } from './LocalizedText';
import { BackHandler, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal } from './LocalizedModal';
import { Action, ConfirmationActions } from './Action';
import { TVChoices } from './PluginFields';
import { TVLocaleSettings } from './TVLocaleSettings';

type Panel = 'sections' | 'libraries' | 'display' | 'language';
type Editor = ReturnType<typeof useHomeEditor>;
type Confirmation = { text: string; label: string; confirm(): void };

export function TVHomeSettings({ hub, home, hero, localePrefs, close }: {
  localePrefs: ReturnType<typeof useLocalePreferences>;
  hub: HomeClient & import('@mediamanager/app-state/preferences').PreferenceStore; home: LibraryHome; hero: ReturnType<typeof usePreference<'hero_enabled'>>; close(): void;
}) {
  const t = useMessages(), [selected, select] = useState(home.template!.slot.slotId);
  const account = home.accounts.find(row => row.slot.slotId === selected) ?? home.template!;
  const [panel, setPanel] = useState<Panel>('sections'), [dirty, setDirty] = useState(false);
  const local = useVideoPreferences(hub, true);
  const [confirmation, ask] = useState<Confirmation>();
  const controller = useHomeEditor(hub, home, account);
  const { editor, error, saving, saved } = controller;
  function change(action: () => void) {
    if (saving) return;
    if (dirty) ask({ text: t('catalog:discard'), label: t('catalog:discardChanges'), confirm() { setDirty(false); action(); } });
    else action();
  }
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { change(close); return true; });
    return () => listener.remove();
  });
  return <View className="flex-1 gap-4">
    <View className="flex-row items-center gap-4">
      <Text accessibilityRole="header" className="flex-1 text-ink text-3xl font-semibold">{t('home:customize')}</Text>
      <Action label={t('common:close')} preferred disabled={saving} press={() => change(close)} />
    </View>
    <View className="flex-row flex-wrap gap-3">
      <TVChoices label={t('home:server')} selected={[account.slot.slotId]} disabled={saving}
        choices={accountChoices(home.accounts.map(row => row.slot))}
        choose={id => change(() => select(id))} />
      <Action toggle label={t('home:hero')} checked={hero.value === 'true'} press={() => hero.update(hero.value === 'true' ? 'false' : 'true')} />
      {deviceVideoOptions.map(name => <Action key={name} toggle label={t(`library:${name}` as const)} checked={local[name].value === 'true'}
        press={() => local[name].update(local[name].value === 'true' ? 'false' : 'true')} />)}
      <Action toggle label={t('home:spoilerBlur')} checked={local.spoilerBlur.value === 'true'}
        press={() => local.spoilerBlur.update(local.spoilerBlur.value === 'true' ? 'false' : 'true')} />
    </View>
    {(hero.failed || home.sourceBadges.failed || home.orders.movies.failed || home.orders.series.failed || local.spoilerBlur.failed ||
      deviceVideoOptions.some(name => local[name].failed)) && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('common:preferenceError')}</Text>}
    <View className="flex-row flex-wrap gap-3">
      {(['sections', 'libraries', 'display', 'language'] as const).map(key => <Action key={key} checked={panel === key} disabled={saving}
        label={t(key === 'sections' ? 'catalog:sections' : key === 'libraries' ? 'home:libraries' : key === 'display' ? 'home:display' : 'home:languageAndRegion')}
        press={() => { if (panel !== key) change(() => setPanel(key)); }} />)}
    </View>
    {error && <View className="flex-row items-center gap-4">
      <Text className="flex-1 text-red-200 text-lg" accessibilityRole="alert">{t(error === 'configuration-changed' ? 'home:changed' :
        error === 'unauthorized' ? 'library:expired' : error === 'forbidden' ? 'catalog:noPermission' : 'library:requestError')}</Text>
      <Action label={t('catalog:refresh')} press={() => change(error === 'configuration-changed' ? home.refresh : controller.retry)} />
    </View>}
    {saved && <Text className="text-ink text-lg">{t('home:saved')}</Text>}
    {panel === 'language' ? (
      <ScrollView className="flex-1" contentContainerStyle={{ gap: 16, padding: 8 }}>
        <TVLocaleSettings localePrefs={localePrefs} preferredAccount={account} homeClient={hub} home={home} />
      </ScrollView>
    ) : editor ? <SettingsPanel key={JSON.stringify([panel, account.slot.slotId, editor.revision])}
      home={home} account={account} editor={editor} controller={controller} panel={panel} dirty={dirty} ask={ask}
      changed={value => { setDirty(value); if (value) controller.dirty(); }} /> :
      !error && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {confirmation && <Modal transparent onRequestClose={() => ask(undefined)}>
      <View className="flex-1 items-center justify-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={{ width: '50%', padding: 28, gap: 16, backgroundColor: '#141416', borderRadius: 24 }}>
          <Text className="text-ink text-xl">{confirmation.text}</Text>
          <ConfirmationActions label={confirmation.label} cancel={() => ask(undefined)}
            confirm={() => { ask(undefined); confirmation.confirm(); }} />
        </TVFocusGuideView>
      </View>
    </Modal>}
  </View>;
}

function Reorder({ index, count, move }: { index: number; count: number; move(to: number): void }) {
  const t = useMessages();
  return <>
    <Action label={t('library:moveUp')} disabled={index === 0} press={() => move(index - 1)} />
    <Action label={t('library:moveDown')} disabled={index === count - 1} press={() => move(index + 1)} />
  </>;
}

function SettingsPanel({ home, account, editor, controller, panel, dirty, changed, ask }: { home: LibraryHome; account: AccountHome;
  editor: SourceHomeEditor; controller: Editor; panel: Panel; dirty: boolean; changed(value: boolean): void; ask(value: Confirmation): void;
}) {
  const t = useMessages(), fixed = account.model.home.format === 'fixed';
  const [blocks, replace] = useState(editor.blocks), [block, configure] = useState<SourceHomeBlock>();
  const [views, update] = useState(editor.views), [patch, setPatch] = useState<Partial<SourceDisplaySettings>>({});
  const values = { ...account.model.settings, ...patch };
  const { saving } = controller;
  function display(next: Partial<SourceDisplaySettings>) { setPatch({ ...patch, ...next }); changed(true); }
  async function save(change: Parameters<Editor['save']>[0]) {
    if (await controller.save(change)) changed(false);
  }
  function changeView(next: SourceLibraryView) {
    update(views.map(view => view.id === next.id ? next : view)); changed(true);
  }
  if (block) return <BlockEditor editor={editor} block={block} change={value => { configure(value); changed(true); }}
    cancel={() => { configure(undefined); changed(false); }} busy={saving} submit={() => void save({ action: 'save', block })} />;
  return <>
    <ScrollView className="flex-1" contentContainerStyle={{ gap: 18, padding: 8 }} keyboardShouldPersistTaps="handled">
      {panel === 'libraries' ? views.map((view, index) => <View key={view.id} className="gap-3 bg-stage p-4 rounded-lg">
        <Text className="text-ink text-xl">{view.name}</Text>
        <View className="flex-row flex-wrap gap-3">
          <Reorder index={index} count={views.length} move={to => { update(moved(views, index, to)); changed(true); }} />
          {view.canSetLanding && view.tabs.length > 1 && <TVChoices disabled={saving} label={t('catalog:landing')}
            selected={[view.defaultLandingTab]} choices={view.tabs.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
            choose={value => changeView({ ...view, defaultLandingTab: value as SourceLibraryView['defaultLandingTab'] })} />}
          {view.canHide && <Action label={t('catalog:hidden')} toggle checked={!!view.hidden} press={() => changeView({ ...view, hidden: !view.hidden })} />}
          {view.canGroup && <Action label={t('catalog:grouped')} toggle checked={!!view.grouped} press={() => changeView({ ...view, grouped: !view.grouped })} />}
          <Action label={t('catalog:excludeFromHome')} toggle checked={view.excludeFromHome}
            press={() => changeView({ ...view, excludeFromHome: !view.excludeFromHome })} />
        </View>
      </View>) : panel === 'display' ? <>
        {(['movies', 'series'] as const).map(category => home.views.some(({ view }) => view.kind === category) &&
          <TVChoices key={category} label={t(category === 'movies' ? 'home:movieOrder' : 'home:episodeOrder')}
            selected={[home.orders[category].value]} disabled={saving}
            choices={[{ value: 'release', label: t(category === 'movies' ? 'catalog:movieDate' : 'catalog:airDate') },
              { value: 'date-added', label: t('catalog:date-added') }]}
            choose={value => home.orders[category].update(value === 'release' ? value : 'date-added')} />)}
        <Action toggle label={t('home:focusedSourceBadges')} checked={home.sourceBadges.value === 'true'}
          press={() => home.sourceBadges.update(home.sourceBadges.value === 'true' ? 'false' : 'true')} />
        {displayToggles.map(name => typeof values[name] === 'boolean' && <Action key={name} label={t(`catalog:${name}` as const)}
          toggle checked={!!values[name]} press={() => display({ [name]: !values[name] })} />)}
        {(['audioLanguage', 'subtitleLanguage'] as const).map(name => values[name] !== undefined && <View key={name}>
          <Text className="text-ink text-lg">{t(`catalog:${name}` as const)}</Text>
          <TextInput className="text-ink bg-stage rounded-lg p-3 text-xl border-2 border-transparent focus:border-white"
            accessibilityLabel={t(`catalog:${name}` as const)} value={values[name]} onChangeText={value => display({ [name]: value })} />
        </View>)}
        {values.segmentStorage && <Text className="text-ink text-xl">{t(values.segmentStorage === 'account' ? 'catalog:accountSegments' : 'catalog:deviceSegments')}</Text>}
        {segmentFields.map(name => values[name] && <TVChoices key={name} label={t(`catalog:${name}` as const)}
          disabled={saving} selected={[String(values[name])]} choices={segmentActions.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
          choose={value => display({ [name]: value })} />)}
        {durationFields.map(name => values[name] !== undefined && <TVChoices key={name} label={t(`catalog:${name}` as const)} disabled={saving}
          selected={[String(values[name])]} choices={durationOptions(name, values[name]!).map(n => ({ value: String(n), label: String(n) }))}
          choose={value => display({ [name]: Number(value) })} />)}
        {(Object.keys(displayMenus) as (keyof typeof displayMenus)[]).map(name => values[name] !== undefined &&
          <TVChoices key={name} label={t(`catalog:${name}` as const)} disabled={saving} selected={[String(values[name])]}
            choices={displayMenus[name].map(value => ({ value, label: t(value === 'image' ? 'catalog:logo' :
              value === 'name' ? 'catalog:channelName' : `catalog:${value}` as const) }))}
            choose={value => display({ [name]: value })} />)}
      </> : editor.readOnly ? <Text className="text-secondary text-lg">{t('catalog:readonly')}</Text> : <>
        {blocks.map((row, i) => <View key={row.id} className="flex-row flex-wrap items-center gap-3 bg-stage rounded-lg p-4">
          {fixed ? <TVChoices label={String(i + 1)} selected={[row.value]} disabled={saving}
            choices={[...row.value === 'unknown' ? ['unknown' as const] : [], ...editor.choices].map(value => ({ value,
              label: t(`home:${value}` as const) + (value === 'default' && row.defaultValue ? ' · ' + t(`home:${row.defaultValue}` as const) : '') }))}
            choose={value => {
              replace(blocks.map(item => item.id === row.id ? { ...item, value: value as SourceHomeBlock['value'] } : item)); changed(true);
            }} /> : <Text className="text-ink text-xl">{row.title || t(`home:${row.value}` as const)}</Text>}
          <Reorder index={i} count={blocks.length} move={to => {
            if (fixed) { replace(fixedReorder(blocks, i, to)); changed(true); }
            else void save({ action: 'move', id: row.id, index: to });
          }} />
          {!fixed && <>
            {editor.choices.some(item => item === row.value) && <Action label={t('catalog:editSection')} press={() => configure(row)} />}
            <Action label={t('catalog:delete')} disabled={saving}
              press={() => ask({ text: editor.resetsWhenEmpty && blocks.length === 1 ? t('catalog:lastSection') :
                row.title || t(`home:${row.value}` as const), label: t('catalog:delete'), confirm() { void save({ action: 'delete', id: row.id }); } })} />
          </>}
        </View>)}
        {!fixed && <Action label={t('catalog:newSection')} disabled={saving} press={() => configure({ id: '', value: 'libraries' })} />}
      </>}
    </ScrollView>
    {(panel !== 'sections' || fixed) && <Action primary label={t('home:save')} disabled={saving || !dirty} press={() => void save(
      panel === 'sections' ? { action: 'replace', values: blocks.map(row => row.value) } : panel === 'display' ?
        { settings: patch } : viewChanges(editor.views, views))} />}
  </>;
}

function BlockEditor({ editor, block, change, busy, cancel, submit }: { editor: SourceHomeEditor; block: SourceHomeBlock;
  change(value: SourceHomeBlock): void; busy: boolean; cancel(): void; submit(): void }) {
  const t = useMessages(), parent = block.value === 'collection' || block.value === 'playlist';
  const views = editor.views.map(view => ({ label: view.name, value: view.id }));
  const items = { imagePreference: ['auto', 'primary', 'thumb'], direction: ['auto', 'horizontal', 'vertical'],
    display: ['always', 'television', 'standard'], viewType: ['poster-cards', 'spotlight', 'buttons', 'list'] } as const;
  const labels = { imagePreference: 'catalog:image', direction: 'catalog:direction', display: 'catalog:display', viewType: 'catalog:view' } as const;
  return <ScrollView contentContainerStyle={{ gap: 16, padding: 8 }} keyboardShouldPersistTaps="handled">
    <TVChoices disabled={busy} label={t('catalog:kind')} selected={[block.value]}
      choices={editor.choices.map(value => ({ value, label: t(`home:${value}` as const) }))}
      choose={value => change({ ...block, value: value as SourceHomeBlock['value'], parentId: undefined })} />
    <TextInput accessibilityLabel={t('catalog:name')} value={block.title ?? ''} placeholder={t('catalog:name')}
      className="text-ink bg-stage rounded-lg p-3 text-xl" onChangeText={title => change({ ...block, title })} />
    {parent ? <TextInput accessibilityLabel={t('catalog:parentId')} value={block.parentId ?? ''} placeholder={t('catalog:parentId')}
      className="text-ink bg-stage rounded-lg p-3 text-xl" onChangeText={parentId => change({ ...block, parentId })} /> :
      <TVChoices disabled={busy} label={t('catalog:parent')} choices={[{ label: t('catalog:all'), value: '' }, ...views]}
        selected={[block.parentId ?? '']} choose={value => change({ ...block, parentId: value || undefined })} />}
    {(Object.keys(items) as (keyof typeof items)[]).map(key => <TVChoices key={key} disabled={busy} label={t(labels[key])}
      selected={[items[key].find(value => value === block[key]) ?? items[key][0]]} choices={items[key].map(value => ({ value,
        label: t(value === 'auto' ? 'common:automatic' : value === 'poster-cards' ? 'catalog:cards' : `catalog:${value}` as const) }))}
      choose={value => change({ ...block, [key]: value })} />)}
    {!!views.length && <TVChoices label={t('catalog:exclude')} multiple disabled={busy} choices={views} selected={block.excludedLibraries ?? []}
      choose={excludedLibraries => change({ ...block, excludedLibraries })} />}
    {block.value === 'resume-video' && <Action label={t('catalog:includeNextUp')} toggle checked={block.includeNextUp ?? true}
      press={() => change({ ...block, includeNextUp: !(block.includeNextUp ?? true) })} />}
    <View className="flex-row gap-3">
      <Action label={t('common:cancel')} disabled={busy} press={cancel} />
      <Action primary label={t('home:save')} disabled={busy || parent && !block.parentId?.trim()} press={submit} />
    </View>
  </ScrollView>;
}
