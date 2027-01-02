import { accountChoices } from '@mediamanager/app-state/accounts';
import type { AccountHome, HomeClient, LibraryHome } from '@mediamanager/app-state/home';
import { changeSectionKind, homeConditions, homeLookups, homeSorts, type HomeCandidateProps,
  deviceDisplayOptions, segmentActions, segmentFields, displayMenus, displayToggles, durationFields, durationOptions,
  fixedChoices, languageRanking, useHomeDraft, useHomeEditor, useLanguageMenus, type HomeSettingsPanel } from '@mediamanager/app-state/home-editor';
import type { useLocalePreferences } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceHomeBlock, SourceHomeEditor, SourceLibraryKind, SourceLibraryTab, SourceLibrarySort, SourceLibraryView } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { Text } from './LocalizedText';
import { BackHandler, ScrollView, TextInput, View } from 'react-native';
import { Action, ConfirmationDialog, LibraryHeading, Reorder, RetryNotice, TVControlsActive } from './Action';
import { TVChoices } from './PluginFields';
import { HomeCandidates } from './HomeCandidates';
import { TVLocaleSettings } from './TVLocaleSettings';
import { TVProxySettings } from './TVProxySettings';

type Panel = HomeSettingsPanel | 'language' | 'proxy';
type Editor = ReturnType<typeof useHomeEditor>;
type Confirmation = { text: string; label: string; confirm(): void };

export function TVDeviceDisplaySwitches({ home, failed }: { home: LibraryHome; failed?: boolean }) {
  const t = useMessages(), options = deviceDisplayOptions(home);
  return <>
    {options.map(({ label, setting }) => <Action key={label} toggle label={t(label)} checked={setting.value === 'true'}
      description={label === 'home:spoilerBlur' ? t('home:spoilerBlurHint') : undefined}
      press={() => setting.update(setting.value === 'true' ? 'false' : 'true')} />)}
    {(failed || options.some(({ setting }) => setting.failed)) &&
      <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('common:preferenceError')}</Text>}
  </>;
}

export function TVHomeSettings({ hub, home, localePrefs, close }: {
  localePrefs: ReturnType<typeof useLocalePreferences>;
  hub: HomeClient & import('@mediamanager/app-state/preferences').PreferenceStore; home: LibraryHome; close(): void;
}) {
  const t = useMessages(), [selected, select] = useState(home.template!.slot.slotId);
  const account = home.accounts.find(row => row.slot.slotId === selected) ?? home.template!;
  const [panel, setPanel] = useState<Panel>('sections');
  const [confirmation, ask] = useState<Confirmation>();
  const controller = useHomeEditor(hub, home, account, panel === 'proxy' ? 'language' : panel);
  const { editor, error, saving, saved } = controller;
  function change(action: () => void) {
    controller.leave(action, confirm => ask({ text: t('catalog:discard'), label: t('catalog:discardChanges'), confirm }));
  }
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { change(close); return true; });
    return () => listener.remove();
  });
  return <View className="flex-1 gap-4">
    <LibraryHeading title={t('home:customize')} preferred disabled={saving} back={() => change(close)} />
    {home.accounts.length > 1 && <TVChoices label={t('home:server')} selected={[account.slot.slotId]} disabled={saving}
      choices={accountChoices(home.accounts.map(row => row.slot))} choose={id => change(() => select(id))} />}
    <View className="flex-row flex-wrap gap-3">
      {(['sections', 'libraries', 'display', 'language', 'proxy'] as const).map(key => <Action key={key} checked={panel === key} disabled={saving}
        label={t(key === 'sections' ? 'catalog:sections' : key === 'libraries' ? 'home:libraries' : key === 'display' ? 'home:display'
          : key === 'proxy' ? 'home:outboundProxy' : 'home:languageAndRegion')}
        press={() => { if (panel !== key) change(() => setPanel(key)); }} />)}
    </View>
    {error && <RetryNotice preferred loading={saving} retryLabel={t('catalog:refresh')}
      error={t(error)} retry={() => change(controller.refresh)} />}
    {saved && !controller.showSave && <SavedStatus />}
    {panel === 'proxy' ? <ScrollView className="flex-1" contentContainerStyle={{ padding: 8 }}><TVProxySettings /></ScrollView> : panel === 'language' ? (
      <ScrollView className="flex-1" contentContainerStyle={{ gap: 16, padding: 8 }}>
        <TVLocaleSettings localePrefs={localePrefs} preferredAccount={account} homeClient={hub} home={home} />
      </ScrollView>
    ) : editor ? <SettingsPanel key={JSON.stringify([panel, account.slot.slotId, editor.revision])}
      home={home} account={account} editor={editor} controller={controller} panel={panel} ask={ask} /> :
      !error && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {confirmation && <ConfirmationDialog title={confirmation.text} label={confirmation.label} cancel={() => ask(undefined)}
      confirm={() => { ask(undefined); confirmation.confirm(); }} />}
  </View>;
}

function SavedStatus() {
  const t = useMessages();
  return <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t('home:saved')}</Text>;
}

function SettingsPanel({ home, account, editor, controller, panel, ask }: { home: LibraryHome; account: AccountHome;
  editor: SourceHomeEditor; controller: Editor; panel: HomeSettingsPanel; ask(value: Confirmation): void;
}) {
  const t = useMessages();
  const { fixed, blocks, block, views, groups, changeGroup, values, display, nextUpDays, canSubmit, configure, reorder, submit, canMoveSection, changeView, chooseSection, editBlock, cancelBlock }
    = useHomeDraft(panel, editor, account, controller);
  const { saving, save } = controller;
  const locked = (key: NonNullable<SourceHomeEditor['readOnlySettings']>[number]) =>
    saving || !!editor.readOnlySettings?.includes(key);
  const menus = useLanguageMenus(panel === 'display' ? editor.trackLanguages : undefined, t('contracts:choice_AnyLanguage'));
  if (block) return <BlockEditor editor={editor} block={block} change={editBlock} candidates={controller.candidates}
    cancel={cancelBlock} busy={saving} submit={() => void save({ action: 'save', block })} />;
  const content = (
    <ScrollView className="flex-1" contentContainerStyle={{ gap: 18, padding: 8 }} keyboardShouldPersistTaps="handled">
      {panel === 'libraries' ? <>{views.map((view, index) => <View key={view.id} className="gap-3 bg-stage p-4 rounded-lg">
        <Text className="text-ink text-xl">{view.name}</Text>
        <View className="flex-row flex-wrap gap-3">
          {!editor.libraryOrganizationReadOnly && <Reorder index={index} count={views.length} move={to => reorder(index, to)} />}
          {view.canSetLanding && view.tabs.length > 1 && <TVChoices disabled={saving} label={t('catalog:landing')}
            selected={[view.defaultLandingTab]} choices={view.tabs.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
            choose={value => changeView({ ...view, defaultLandingTab: value as SourceLibraryView['defaultLandingTab'] })} />}
          {view.canHide && <Action disabled={saving || editor.libraryOrganizationReadOnly} label={t('catalog:hidden')} toggle checked={!!view.hidden} press={() => changeView({ ...view, hidden: !view.hidden })} />}
          <Action disabled={saving || editor.libraryOrganizationReadOnly} label={t('catalog:excludeFromHome')} toggle checked={view.excludeFromHome}
            press={() => changeView({ ...view, excludeFromHome: !view.excludeFromHome })} />
        </View>
      </View>)}
      {groups.length > 0 && <View className="gap-3 bg-stage p-4 rounded-lg">
        <Text className="text-ink text-xl">{t('catalog:grouped')}</Text>
        {groups.map(group => <Action key={group.id} label={group.name} toggle checked={group.grouped} disabled={saving || editor.libraryOrganizationReadOnly}
          press={() => changeGroup(group.id, !group.grouped)} />)}
      </View>}</> : panel === 'display' ? <>
        <Text className="text-ink text-xl">{t('home:deviceAutosave')}</Text>
        <TVDeviceDisplaySwitches home={home} failed={home.orders.movies.failed || home.orders.series.failed} />
        {(['movies', 'series'] as const).map(category => home.views.some(({ view }) => view.kind === category) &&
          <TVChoices key={category} label={t(category === 'movies' ? 'home:movieOrder' : 'home:episodeOrder')}
            selected={[home.orders[category].value]} disabled={saving}
            choices={[{ value: 'release', label: t(category === 'movies' ? 'catalog:movieDate' : 'catalog:airDate') },
              { value: 'date-added', label: t('catalog:date-added') }]}
            choose={value => home.orders[category].update(value === 'release' ? value : 'date-added')} />)}
        <Text className="text-ink text-xl">{t('home:profile')}</Text>
        {displayToggles.map(name => typeof values[name] === 'boolean' && <Action key={name} label={t(`catalog:${name}` as const)}
          toggle disabled={locked(name)} checked={!!values[name]} press={() => display({ [name]: !values[name] })} />)}
        {(['audioLanguage', 'subtitleLanguage'] as const).map(name => {
          const menu = menus[name], value = values[name], label = t(`catalog:${name}` as const);
          if (value === undefined) return null;
          const ranking = languageRanking(values, name);
          if (menu && ranking) return <View key={name} className="gap-2">
            <TVChoices multiple label={label} selected={ranking.selected} disabled={locked(name)} choices={menu.options}
              search={{ keywords: menu.keywords }} choose={next => display(ranking.choose(next))} />
            {!ranking.selected.length && <Text className="text-secondary text-lg">{t('contracts:choice_AnyLanguage')}</Text>}
            {ranking.selected.map((code, index) => <View key={code} className="flex-row flex-wrap items-center gap-3">
              <Text className="text-ink text-lg">{index + 1}. {menu.labels.get(code) ?? code}</Text>
              {!locked(name) && ranking.selected.length > 1 && <Reorder index={index} count={ranking.selected.length}
                move={to => display(ranking.move(index, to))} />}
            </View>)}
          </View>;
          return menu ? <TVChoices key={name} label={label} selected={[value]} disabled={locked(name)} choices={menu.choices}
            search={{ keywords: menu.keywords }} choose={code => display({ [name]: code })} />
            : <View key={name}><Text className="text-ink text-lg">{label}</Text>
              <TextInput className="text-ink bg-stage rounded-lg p-3 text-xl border-2 border-transparent focus:border-white"
                accessibilityLabel={label} value={value} editable={!locked(name)} onChangeText={code => display({ [name]: code })} /></View>;
        })}
        {durationFields.map(name => values[name] !== undefined && <TVChoices key={name} label={t(`catalog:${name}` as const)} disabled={locked(name)}
          selected={[String(values[name])]} choices={durationOptions(name, values[name]!).map(n => ({ value: String(n), label: String(n) }))}
          choose={value => display({ [name]: Number(value) })} />)}
        {(Object.keys(displayMenus) as (keyof typeof displayMenus)[]).map(name => values[name] !== undefined &&
          <TVChoices key={name} label={t(`catalog:${name}` as const)} disabled={locked(name)} selected={[String(values[name])]}
            choices={(name === 'subtitleMode' && editor.subtitleModes || displayMenus[name]).map(value => ({ value, label: t(value === 'image' ? 'catalog:logo' :
              value === 'name' ? 'catalog:channelName' : `catalog:${value}` as const) }))}
            choose={value => display({ [name]: value })} />)}
        {(nextUpDays || values.enableRewatching !== undefined) && <Text className="text-ink text-xl">{t('catalog:deviceNextUp')}</Text>}
        {values.enableRewatching !== undefined && <Action label={t('catalog:enableRewatching')} toggle checked={values.enableRewatching}
          disabled={locked('enableRewatching')} press={() => display({ enableRewatching: !values.enableRewatching })} />}
        {nextUpDays && <View>
          <Text className="text-ink text-lg">{t('catalog:maxDaysForNextUp')}</Text>
          <TextInput className="text-ink bg-stage rounded-lg p-3 text-xl border-2 border-transparent focus:border-white"
            accessibilityLabel={t('catalog:maxDaysForNextUp')} value={nextUpDays.value} keyboardType="number-pad"
            editable={!locked('maxDaysForNextUp')} onChangeText={nextUpDays.change} />
          {nextUpDays.invalid && <Text accessibilityRole="alert" className="text-ink text-lg">{t('catalog:nextUpDaysRange')}</Text>}
        </View>}
        {values.segmentStorage && segmentFields.some(name => values[name]) &&
          <Text className="text-ink text-xl">{t(values.segmentStorage === 'account' ? 'catalog:accountSegments' : 'catalog:deviceSegments')}</Text>}
        {segmentFields.map(name => values[name] && <TVChoices key={name} label={t(`catalog:${name}` as const)}
          disabled={locked(name)} selected={[String(values[name])]} choices={segmentActions.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
          choose={value => display({ [name]: value })} />)}
      </> : editor.readOnly ? <Text className="text-secondary text-lg">{t('catalog:readonly')}</Text> : <>
        {blocks.map((row, i) => <View key={row.id} className="flex-row flex-wrap items-center gap-3 bg-stage rounded-lg p-4">
          {fixed ? <TVChoices label={String(i + 1)} selected={[row.value]} disabled={saving}
            choices={fixedChoices(row, editor.choices).map(value => ({ value,
              label: t(`home:${value}` as const) + (value === 'default' && row.defaultValue ? ' · ' + t(`home:${row.defaultValue}` as const) : '') }))}
            choose={value => chooseSection(row.id, value as SourceHomeBlock['value'])} /> :
            <Text className="text-ink text-xl">{row.title || t(`home:${row.value}` as const)}</Text>}
          <Reorder index={i} count={blocks.length} canMove={canMoveSection} move={to => reorder(i, to)} />
          {!fixed && <>
            {editor.choices.some(item => item === row.value) && <Action label={t('catalog:editSection')}
              accessibilityLabel={t('catalog:editSection') + ' · ' + (row.title || t(`home:${row.value}` as const))}
              disabled={saving} press={() => configure(row)} />}
            <Action label={t('catalog:delete')} disabled={saving}
              accessibilityLabel={t('catalog:delete') + ' · ' + (row.title || t(`home:${row.value}` as const))}
              press={() => ask({ text: editor.resetsWhenEmpty && blocks.length === 1 ? t('catalog:lastSection') :
                row.title || t(`home:${row.value}` as const), label: t('catalog:delete'), confirm() { void save({ action: 'delete', id: row.id }); } })} />
          </>}
        </View>)}
        {!fixed && <Action label={t('catalog:newSection')} disabled={saving} press={() => configure({ id: '', value: 'libraries' })} />}
      </>}
    </ScrollView>
  );
  return <>
    <TVControlsActive.Provider value={!saving}>{content}</TVControlsActive.Provider>
    {controller.showSave && (controller.saved ? <SavedStatus /> : controller.saveFailed
      ? <RetryNotice preferred error={t('home:saveFailed')} loading={saving} retry={submit} />
      : <Action primary label={t('home:save')} disabled={!canSubmit} pending={saving} press={submit} />)}
  </>;
}

function BlockEditor({ editor, block, change, busy, cancel, submit, candidates }: { editor: SourceHomeEditor; block: SourceHomeBlock;
  candidates: HomeCandidateProps['load'];
  change(value: SourceHomeBlock): void; busy: boolean; cancel(): void; submit(): void }) {
  const t = useMessages(), parent = block.value === 'collection' || block.value === 'playlist';
  const views = editor.views.map(view => ({ label: view.name, value: view.id }));
  const lookups = homeLookups(editor, block, candidates, change, t), options = block.value === 'items' && editor.criteria;
  const query = block.criteria ?? {};
  const patch = (values: NonNullable<SourceHomeBlock['criteria']>) => change({ ...block, criteria: { ...query, ...values } });
  const items = { imagePreference: ['auto', 'primary', 'thumb'], direction: ['auto', 'horizontal', 'vertical'],
    display: ['always', 'television', 'standard'], viewType: ['poster-cards', 'spotlight', 'buttons', 'list'] } as const;
  const labels = { imagePreference: 'catalog:image', direction: 'catalog:direction', display: 'catalog:display', viewType: 'catalog:view' } as const;
  return <ScrollView contentContainerStyle={{ gap: 16, padding: 8 }} keyboardShouldPersistTaps="handled">
    <TVChoices disabled={busy} label={t('catalog:kind')} selected={[block.value]}
      choices={editor.choices.map(value => ({ value, label: t(`home:${value}` as const) }))}
      choose={value => change(changeSectionKind(block, value as SourceHomeBlock['value']))} />
    <TextInput editable={!busy} accessibilityLabel={t('catalog:name')} value={block.title ?? ''} placeholder={t('catalog:name')}
      className="text-ink bg-stage rounded-lg p-3 text-xl" onChangeText={title => change({ ...block, title })} />
    {parent ? !lookups.length && <TextInput editable={!busy} accessibilityLabel={t('catalog:parentId')} value={block.parentId ?? ''} placeholder={t('catalog:parentId')}
      className="text-ink bg-stage rounded-lg p-3 text-xl" onChangeText={parentId => change({ ...block, parentId })} /> :
      (!editor.libraryParents || block.value !== 'unknown' && editor.libraryParents.includes(block.value)) &&
      <TVChoices disabled={busy} label={t('catalog:parent')} choices={[{ label: t('catalog:all'), value: '' }, ...views]}
        selected={[block.parentId ?? '']} choose={value => change({ ...block, parentId: value || undefined })} />}
    {options && <>
      {!!options.types.length && <TVChoices multiple disabled={busy} label={t('home:mediaKinds')} selected={query.types ?? []}
        choices={options.types.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
        choose={types => patch({ types: types as SourceLibraryTab[] })} />}
      {!!options.libraries.length && <TVChoices multiple disabled={busy} label={t('home:libraryKinds')} selected={query.libraries ?? []}
        choices={options.libraries.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
        choose={libraries => patch({ libraries: libraries as SourceLibraryKind[] })} />}
      {homeConditions(options, t).map(({ key, label, choices }) => <TVChoices key={key} disabled={busy} label={label}
        selected={[query[key] == null ? '' : String(query[key])]} choices={choices}
        choose={value => patch({ [key]: value ? value === 'true' : undefined })} />)}
      {!!options.sorts.length && <TVChoices disabled={busy} label={t('catalog:sort')} choices={homeSorts(options, t)}
        selected={[query.sort ?? '']} choose={value => patch({ sort: value ? value as SourceLibrarySort : undefined,
          descending: !!value && value !== 'random' && query.descending })} />}
      {query.sort && query.sort !== 'random' && <Action label={t('catalog:descending')} toggle checked={!!query.descending}
        disabled={busy} press={() => patch({ descending: !query.descending })} />}
    </>}
    {lookups.map(input => <HomeCandidates key={input.group} {...input} busy={busy} />)}
    {(Object.keys(items) as (keyof typeof items)[]).map(key => <TVChoices key={key} disabled={busy} label={t(labels[key])}
      selected={[items[key].find(value => value === block[key]) ?? items[key][0]]} choices={items[key].map(value => ({ value,
        label: t(value === 'auto' ? 'common:automatic' : value === 'poster-cards' ? 'catalog:cards' : `catalog:${value}` as const) }))}
      choose={value => change({ ...block, [key]: value })} />)}
    {!!views.length && <TVChoices label={t('catalog:exclude')} multiple disabled={busy} choices={views} selected={block.excludedLibraries ?? []}
      choose={excludedLibraries => change({ ...block, excludedLibraries })} />}
    {block.value === 'resume-video' && <Action label={t('catalog:includeNextUp')} disabled={busy} toggle checked={block.includeNextUp ?? true}
      press={() => change({ ...block, includeNextUp: !(block.includeNextUp ?? true) })} />}
    <View className="flex-row gap-3">
      <Action label={t('common:cancel')} disabled={busy} press={cancel} />
      <Action primary label={t('home:save')} pending={busy} disabled={parent && !block.parentId?.trim()} press={submit} />
    </View>
  </ScrollView>;
}
