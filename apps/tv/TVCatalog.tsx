import { catalogPhotos } from '@mediamanager/app-state/photos';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { catalogCount, catalogEmpty, catalogIdentifiers, catalogShapes, catalogSizes, catalogVideoChoices, catalogLyricChoices, catalogMetadataChoices,
  catalogResultTab, type CatalogSelection as Filters,
  routeViews, searchLayout, useCatalogControls, useCatalogLayout, useCatalogPages, type CatalogRoute } from '@mediamanager/app-state/catalog';
import { cardKey, catalogPageSize, type CatalogCard, type HomeClient, type LibraryHome } from '@mediamanager/app-state/home';
import { localSearchId, useSearchScope, type SearchGroupStore, type SearchScopeSelection } from '@mediamanager/app-state/search-scope';
import { TVSearchSources } from './TVSearchSources';
import { listMedia } from './media-cache';
import type { CachedMedia, MediaKind } from './media-files';
import { VideoPlayer } from './VideoPlayer';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceCardShape, SourceLibrarySort, SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal } from './LocalizedModal';
import { Action, CatalogTabs, ConfirmationDialog, RetryNotice, actionListContent } from './Action';
import { TVChoices } from './PluginFields';
import { TVCard, televisionGrid, type TVCardActions } from './TVCard';

export type SearchVisit = SearchScopeSelection & { term: string; group?: SourceSearchGroup };

export function TVCatalog({ route, home, hub, plugins, actions, insets, visitFolder, restore, visit }: { route: CatalogRoute; home: LibraryHome; hub: HomeClient & SearchGroupStore; actions: TVCardActions;
  restore?: SearchVisit; visit: RefObject<SearchVisit | undefined>;
  visitFolder(next: import('@mediamanager/app-state/catalog').LibraryRoute): void;
  plugins: readonly import('@mediamanager/app-state/library').RegisteredSourcePluginInfo[];
  insets: { paddingHorizontal: number; paddingVertical: number } }) {
  const t = useMessages(), search = route.type === 'search', views = routeViews(route, home), first = views[0]?.view;
  const { tabs, tab, resultTab, selectTab, sort, descending, order, releaseLabel, sorts, canFilter, film, playbackFilter,
    letter, jump, filters, filter, appliedFilters, removeFilter, reset } = useCatalogControls(route, views, home.orders, t);
  const [query, type] = useState(restore?.term ?? ''), [term, commit] = useState(query), [group, choose] = useState(restore?.group);
  const [draft, edit] = useState<Filters>();
  const { shape: libraryShape, size, change } = useCatalogLayout(resultTab, first?.defaultViewShape);
  const [error, fail] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const delay = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(delay.current); }, []);
  const scope = useSearchScope(hub, home.scope.slots, true, search, undefined, restore);
  useLayoutEffect(() => {
    visit.current = search ? { term, group, checked: scope.checked, overrides: scope.overrides } : undefined;
  }, [visit, search, term, group, scope.checked, scope.overrides]);
  const accounts = search ? home.accounts.filter(row => scope.selected.includes(row.slot.slotId)) : home.accounts;
  const groups = [...new Set(accounts.flatMap(a => a.model.search?.groups ?? []))];
  const local = search && scope.selected.includes(localSearchId);
  const [cache, setCache] = useState<(CachedMedia & { kind: MediaKind })[]>([]);
  if (local) {
    if (cache.some(item => item.kind === 'video') && !groups.includes('videos')) groups.push('videos');
    if (cache.some(item => item.kind === 'photo') && !groups.includes('photos')) groups.push('photos');
  }
  const currentGroup = group && groups.includes(group) ? group : undefined;
  const [playing, play] = useState<(typeof cache)[number]>();
  useEffect(() => {
    if (!local) return;
    try { setCache((['video', 'photo'] as const).flatMap(kind => listMedia(kind).map(item => ({ ...item, kind })))); }
    catch { setCache([]); fail(true); }
  }, [local]);
  const identifiers = search ? catalogIdentifiers(term, plugins) : undefined;
  const matches = term && local && !identifiers ? cache.filter(item => (!currentGroup || currentGroup === (item.kind === 'video' ? 'videos' : 'photos')) &&
    item.name.toLocaleLowerCase().includes(term.toLocaleLowerCase())) : [];
  const pages = useCatalogPages(hub, home, route, { tab, sort, descending, filters, group: identifiers ? 'videos' : currentGroup,
    text: identifiers ? undefined : term, identifiers, limit: catalogPageSize, letter,
    sourceIds: search ? scope.selected : undefined }, true, visitFolder, draft);
  const { facets } = pages;
  const video = catalogVideoChoices(pages.filterTargets, t, tab);
  const lyrics = catalogLyricChoices(pages.targets, t);
  const metadata = catalogMetadataChoices(pages.filterTargets, t);
  const applied = appliedFilters(facets.menus, pages.targets);
  const indexVisible = !actions.merged && !!pages.alphabet;
  const results = search && searchLayout(pages.entries, currentGroup);
  const shape = results && !results.mixed.length ? results.shape : libraryShape;
  const width = actions.width - (indexVisible ? 88 : 0), layout = televisionGrid(shape, width, size);
  const [photo, view] = useState<string>();
  const [anchor, remember] = useState(actions.selection);
  const list = useRef<FlashListRef<CatalogCard>>(null);
  const visible = useRef<string | undefined>(undefined);
  const index = Math.max(0, pages.entries.findIndex(entry => cardKey(entry) === anchor));
  const history = accounts.filter(row => row.model.search?.empty === 'recent');
  const recent = pages.history;
  const title = search ? t('library:search') : route.type === 'category' ? t(`catalog:${route.kind}` as const) : route.title ?? first?.name;
  function submit(value: string) {
    clearTimeout(delay.current);
    const text = value.trim(); commit(text);
    if (!text) choose(undefined);
  }
  async function clearHistory() {
    fail(false);
    try { await recent.clear(); } catch { fail(true); }
  }
  const cardActions: TVCardActions = { ...actions, merged: actions.merged || search && accounts.length > 1, width, selection: anchor,
    select(entry, action) {
      const account = history.find(row => row.slot.slotId === entry.slot.slotId);
      if (search && term && account) void hub.recordSearch(entry.slot.slotId, account.model.revision, [entry.card.id]).catch(() => fail(true));
      if (entry.card.kind === 'photo') view(cardKey(entry));
      else actions.select(entry, action);
    } };
  const failed = pages.failed.length > 0;
  const filtered = !!applied.length || !!letter;
  const count = pages.entries.length;
  const showTools = count > 0 || filtered || !!pages.pending.length || sorts && sort !== 'title';
  if (playing?.kind === 'video') return <VideoPlayer item={playing} insets={insets} close={() => play(undefined)} />;
  if (playing) return <TVPhotoLightbox first={playing.uri} feed={{ slides: matches.filter(item => item.kind === 'photo').map(item =>
    ({ key: item.uri, id: item.uri, title: item.name, photo: { kind: 'photo', id: item.uri, title: item.name, imageUrl: item.uri } })) }}
    close={() => play(undefined)} />;
  if (photo) return <TVPhotoLightbox first={photo} feed={catalogPhotos(hub, pages)} close={key => {
    remember(key); view(undefined);
  }} />;
  return <View className="flex-1 gap-3">
    <Text accessibilityRole="header" numberOfLines={1} className="text-ink text-4xl font-semibold">{title}</Text>
    {!!pages.parents.length && <ScrollView horizontal accessibilityLabel={t('catalog:folderPath')} style={{ maxHeight: 76 }}
      contentContainerStyle={actionListContent}>
      {pages.parents.map((parent, i) => <Action key={i} label={parent.title!} press={() => visitFolder(parent)} />)}
    </ScrollView>}
    {search ? <>
      <TextInput autoFocus={!actions.selection} accessibilityLabel={t('catalog:query')} value={query} placeholder={t('catalog:query')}
        className="bg-stage text-ink border-2 border-transparent focus:border-white rounded-lg p-3 text-xl"
        autoCapitalize="none" autoCorrect={false} onSubmitEditing={() => submit(query)} onChangeText={value => {
          type(value); clearTimeout(delay.current);
          if (!value) submit(''); else delay.current = setTimeout(() => submit(value), 250);
        }} />
      <TVSearchSources scope={scope} />
      {!!matches.length && <ScrollView horizontal style={{ maxHeight: 76 }} contentContainerStyle={actionListContent}>
        {matches.map(item => <Action label={item.name} key={item.uri} press={() => play(item)} />)}
      </ScrollView>}
      {!!term && !identifiers && <ScrollView horizontal style={{ maxHeight: 76 }} contentContainerStyle={actionListContent}>
        <Action label={t('catalog:all')} checked={!currentGroup} press={() => choose(undefined)} />
        {groups.map(key => <Action key={key} label={t(`catalog:${key}` as const)} checked={currentGroup === key} press={() => choose(key)} />)}
      </ScrollView>}
      {(pages.both || !!recent.choices.length) && <ScrollView horizontal style={{ maxHeight: 76 }} contentContainerStyle={actionListContent}>
        {pages.both && <>
          <Action label={t('catalog:recentSearch')} checked={pages.feed === 'recent'} disabled={recent.clearing} press={() => recent.select('recent')} />
          <Action label={t('catalog:suggestions')} checked={pages.feed === 'suggestions'} disabled={recent.clearing} press={() => recent.select('suggestions')} />
        </>}
        {recent.choices.map(choice => <Action key={choice.slotId} disabled={recent.clearing}
          label={t('catalog:clearHistory') + (accounts.length > 1 ? ' · ' + choice.label : '')} press={() => recent.ask(choice)} />)}
      </ScrollView>}
      {recent.review && <ConfirmationDialog title={t('catalog:clearHistory')} label={t('catalog:clearHistory')}
        cancel={() => recent.ask()} busy={recent.clearing} confirm={() => void clearHistory()}>
        <Text className="text-secondary text-lg">{t('catalog:clearHistoryConfirm', { name: recent.review.label })}</Text>
      </ConfirmationDialog>}
    </> : <>
      {!(route.type === 'library' && (route.parentId || route.filters)) && <CatalogTabs items={tabs} selected={tab}
        label={value => t(`catalog:${value}` as const)}
        select={value => { if (tab !== value) { selectTab(value); remember(undefined); } }} />}
      {showTools && <ScrollView horizontal style={{ maxHeight: 76 }} contentContainerStyle={{ gap: 12, padding: 8, alignItems: 'center' }}>
        {count > 0 && <Text className="text-secondary text-lg">{catalogCount(count, t, pages.total)}</Text>}
        {!!pages.suggestions.length && <TVChoices label={t('catalog:suggestions')} disabled={false}
          choices={[{ value: 'all', label: t('catalog:all') }, ...pages.suggestions]} selected={[pages.group ?? 'all']}
          choose={next => { remember(undefined); pages.selectSuggestion(next[0] ?? 'all'); }} />}
        {sorts && <>
          <TVChoices label={t('catalog:sort')} disabled={false} selected={[pages.mixed ? 'random' : sort]}
            choices={sorts
              .map(value => ({ value, label: t(`catalog:${value === 'release' ? releaseLabel : value}` as const), disabled: value === 'random' && (!!pages.pending.length || !count) }))}
            choose={value => {
              if (value === 'random') { pages.shuffle(); return; }
              if (pages.mixed) pages.shuffle();
              order(value as SourceLibrarySort);
            }} />
          {!pages.mixed && <Action label={t('catalog:descending')} checked={descending} toggle press={() => order(sort, !descending)} />}
        </>}
        {canFilter &&
          <Action label={t('catalog:filter')} press={() => edit(filters)} />}
        {!!applied.length && <Action label={t('catalog:reset')} press={reset} />}
        {applied.map(({ key, label }) => <Action key={key} icon="close" label={label}
          accessibilityLabel={t('catalog:clear') + ' · ' + label} press={() => removeFilter(key)} />)}
        <TVChoices label={t('catalog:view')} disabled={false} selected={[shape]}
          choices={catalogShapes.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
          choose={value => { remember(visible.current); change({ shape: value as SourceCardShape }); }} />
        <TVChoices label={t('catalog:size')} disabled={false} selected={[String(size)]}
          choices={catalogSizes.map((id, i) => ({ value: String(i - 1), label: t(`catalog:${id}` as const) }))}
          choose={value => { remember(visible.current); change({ size: Number(value) as -1 | 0 | 1 }); }} />
      </ScrollView>}
    </>}
    {error && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>}
    {home.orders.failed && <Text accessibilityRole="alert" className="text-red-200">{t('common:preferenceError')}</Text>}
    {pages.failed.map(item => <RetryNotice key={item.id} error={t('library:sourceUnavailable', { names: home.sourceName(item.slot) })}
      loading={pages.pending.includes(item)} retry={() => pages.retry(item)} />)}
    {pages.initial && <Text className="text-secondary text-xl">{t('library:loading')}</Text>}
    <View className="flex-1 flex-row gap-3">
      <View className="flex-1">
        <FlashList ref={list} key={JSON.stringify([layout.count, shape, pages.key])} data={pages.entries} numColumns={layout.count}
          initialScrollIndex={pages.entries.length ? index : undefined} drawDistance={480} keyExtractor={cardKey}
          onViewableItemsChanged={({ viewableItems }) => { visible.current = viewableItems[0]?.key; }}
          onEndReached={() => { if (!pages.mixed && !pages.pending.length) pages.autoLoadMore(); }}
          ListHeaderComponent={pages.showPrevious ? <Action label={t('library:previousPage')}
            pending={pages.loadingPrevious} press={pages.loadPrevious} /> : null}
          ListFooterComponent={pages.showMore ? <Action label={t('home:more')}
            pending={pages.loadingMore} press={pages.loadMore} /> : null}
          ListEmptyComponent={failed || pages.pending.length || matches.length || home.pending.length ? null : <Text className="text-secondary text-xl">
            {t(identifiers && !pages.targets.length ? 'catalog:unsupportedLink' : search && !scope.selected.length ? 'catalog:selectSources' : search && !groups.length && !local ? 'catalog:noSource' :
              search && term.length === 1 && pages.targets.some(row => row.model.search?.shortTermHint) ? 'catalog:shortTerm' : !search ? catalogEmpty(tab, filtered).title : term ? 'home:noResults' : 'catalog:searchPrompt')}</Text>}
          renderItem={({ item, target, index }) => <View style={{ paddingVertical: 10, paddingHorizontal: 8 }}>
            {target === 'Cell' ? <TVCard entry={item} shape={shape} actions={cardActions} first={index === 0 && !search} adjust={size} /> :
              <View style={{ width: layout.size, aspectRatio: layout.ratio }} />}
          </View>} />
      </View>
      {indexVisible && <ScrollView style={{ maxWidth: 76 }} contentContainerStyle={{ gap: 10, padding: 8 }}>
        {pages.prefixes.map(value => <Action key={value} checked={value === letter} label={value}
          onFocus={() => {
            clearTimeout(timer.current);
            if (value !== letter) timer.current = setTimeout(() => jump(value, pages), 600);
          }}
          onBlur={() => clearTimeout(timer.current)} press={() => {
            clearTimeout(timer.current);
            const position = jump(value, pages);
            if (position !== undefined) void list.current?.scrollToIndex({ index: position, animated: false });
          }} />)}
      </ScrollView>}
    </View>
    {draft && <Modal transparent onRequestClose={() => edit(undefined)}>
      <View className="flex-1 items-center justify-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusLeft trapFocusRight trapFocusDown trapFocusUp
          style={{ backgroundColor: '#141416', width: '52%', maxHeight: '85%', padding: 28, gap: 16, borderRadius: 24 }}>
          <Text accessibilityRole="header" className="text-ink text-2xl">{t('catalog:filter')}</Text>
          <ScrollView contentContainerStyle={actionListContent} style={{ flexShrink: 1 }}>
            {!!video.levels.length && <TVChoices label={t('catalog:seriesDisplay')} disabled={false}
              choices={video.levels} selected={[catalogResultTab('series', draft)!]}
              choose={next => edit(video.filterLevel(draft, next[0]))} />}
            {playbackFilter && <TVChoices label={t('catalog:state')} disabled={false} selected={[draft.resumable ? 'progress' :
              draft.played === undefined ? 'all' : draft.played ? 'played' : 'unplayed']}
              choices={(['all', 'played', 'unplayed', 'progress'] as const).map(value => ({ value, label: t(`catalog:${value}` as const) }))}
              choose={value => edit({ ...draft, played: ['played', 'unplayed'].includes(value) ? value === 'played' : undefined,
                resumable: value === 'progress' || undefined })} />}
            <Action label={t('catalog:favorites')} toggle checked={!!draft.favorite} press={() => edit({ ...draft, favorite: !draft.favorite || undefined })} />
            {pages.canFilterDuplicates && <Action label={t('catalog:duplicates')} toggle checked={!!draft.duplicates}
              press={() => edit({ ...draft, duplicates: !draft.duplicates || undefined, groupCollections: undefined })} />}
            {!!video.statuses.length && (video.multipleStatuses
              ? <TVChoices label={t('catalog:seriesStatus')} multiple disabled={false} choices={video.statuses}
                selected={draft.seriesStatuses ?? []} choose={next => edit(video.filterStatuses(draft, next))} />
              : <TVChoices label={t('catalog:seriesStatus')} disabled={false} choices={video.singleStatus}
                selected={draft.seriesStatuses ?? ['any']} choose={next => edit(video.filterStatuses(draft, [next]))} />)}
            {!!video.episodes.length && <TVChoices label={t('catalog:showEpisodes')} multiple disabled={false}
              choices={video.episodes} selected={draft.episodeFilters ?? []} choose={next => edit(video.filterEpisodes(draft, next))} />}
            {facets.loading && !facets.failed.length && <Text className="text-secondary text-xl">{t('library:loading')}</Text>}
            {!!facets.failed.length && <RetryNotice error={t('library:sourceUnavailable', { names: facets.failed.join(', ') })}
              loading={facets.loading} retry={facets.retry} />}
            {facets.menus.map(({ name, title, choices }) => <TVChoices key={name} label={t(title)} multiple
              disabled={false} selected={draft[name] ?? []} choices={choices}
              choose={next => edit({ ...draft, [name]: next.length ? next : undefined })} />)}
            {(film || catalogResultTab(tab, draft) === 'episodes') && <>
              {!!video.resolutions.length && <TVChoices label={t('catalog:resolution')} disabled={false} choices={video.resolutions}
                selected={[draft.resolution ?? 'any']} choose={next => edit({ ...draft, resolution: video.resolution(next[0]) })} />}
              {!!video.features.length && <TVChoices label={t('catalog:featureList')} multiple disabled={false} choices={video.features}
                selected={draft.videoFeatures ?? []} choose={next => edit({ ...draft, videoFeatures: video.selected(next) })} />}
              {pages.filterTargets.every(v => v.view?.canFilterHdr) && <Action label={t('catalog:hdr')} toggle checked={!!draft.hdr}
                press={() => edit({ ...draft, hdr: !draft.hdr || undefined })} />}
            </>}
            {lyrics && <TVChoices label={t('library:lyrics')} choices={lyrics} disabled={false}
              selected={lyrics.filter(choice => choice.present === draft.lyrics).map(choice => choice.value)}
              choose={next => edit({ ...draft, lyrics: lyrics.find(choice => choice.value === next[0])?.present })} />}
            {metadata.conditions.map(({ key, label }) => <TVChoices key={key} label={label} multiple disabled={false}
              choices={metadata.fields} selected={draft[key] ?? []} choose={next => edit(metadata.change(draft, key, next))} />)}
            {!!metadata.locks.length && <TVChoices label={t('catalog:metadataLock')} choices={metadata.locks} disabled={false}
              selected={metadata.locks.filter(choice => choice.locked === draft.metadataLocked).map(choice => choice.value)}
              choose={next => edit(metadata.lock(draft, next[0]))} />}
            {tab === 'movies' && metadata.canGroup(draft) && views.every(v => v.view.collectionGrouping === 'optional') && <TVChoices label={t('catalog:group')}
              disabled={false} selected={[draft.groupCollections === undefined ? 'auto' : draft.groupCollections ? 'on' : 'off']}
              choices={(['auto', 'on', 'off'] as const).map(value => ({ value, label: t(value === 'auto' ? 'common:automatic' : `common:${value}` as const) }))}
              choose={value => edit({ ...draft, groupCollections: value === 'auto' ? undefined : value === 'on' })} />}
          </ScrollView>
          <View className="flex-row gap-3">
            <Action label={t('catalog:reset')} press={() => edit({})} /><Action label={t('common:cancel')} press={() => edit(undefined)} />
            <Action primary label={t('common:apply')} press={() => { filter(draft); edit(undefined); }} />
          </View>
        </TVFocusGuideView>
      </View>
    </Modal>}
  </View>;
}
