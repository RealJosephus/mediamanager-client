import { accountChoices } from '@mediamanager/app-state/accounts';
import { homePhotos } from '@mediamanager/app-state/photos';
import { TVPhotoLightbox } from './TVPhotoLightbox';
import { canAddToList, type useListNavigation } from '@mediamanager/app-state/playlists';
import { mediaHeading } from '@mediamanager/app-state/video';
import { cardOpenLabel, catalogTarget, folderPath, type CatalogRoute } from '@mediamanager/app-state/catalog';
import { cardKey, homeSectionTitle, homeSlots, mediaCategories, musicSource, useSearchLibrary, type CatalogCard, type LibraryHome } from '@mediamanager/app-state/home';
import { TVChoices } from './PluginFields';
import { styles, televisionGrid, TVCard, type TVCardActions } from './TVCard';
import { tileColumns, type IconName } from '@mediamanager/design-tokens';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceCardShape, SourceHomeView } from '@mediamanager/plugin-sdk';
import { createRef, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { AccessibilityInfo, Animated, findNodeHandle, Image, Platform, Pressable, type PressableInstance, ScrollView, StyleSheet, TVFocusGuideView, View, useWindowDimensions } from 'react-native';
import { Modal } from './LocalizedModal';
import { Action, ConfirmationActions, PanelHeading } from './Action';
import { TVFolioSymbol } from './Brand';
import { Icon } from './Icon';
import { TVCatalog, type SearchVisit } from './TVCatalog';
import { TVHomeSettings } from './TVHomeSettings';
import type { openLibrary } from './library';

type Page = CatalogRoute | 'libraries' | 'settings';
export type HomeLocation = { path: Page[]; selection?: string; search?: SearchVisit };
type Props = {
  localePrefs: ReturnType<typeof import('@mediamanager/app-state/preferences').useLocalePreferences>;
  plugins: readonly import('@mediamanager/app-state/library').RegisteredSourcePluginInfo[];
  preferredRef: TVCardActions['preferredRef'];
  lists: ReturnType<typeof useListNavigation>;
  editMetadata: import('@mediamanager/app-state/admin').EditMetadata;
  hub: Awaited<ReturnType<typeof openLibrary>>; home: LibraryHome; merged: boolean;
  location: HomeLocation; navigate(location: HomeLocation): void;
  busy: boolean; message: string; insets: { paddingHorizontal: number; paddingVertical: number };
  files(): void; sources(): void; retry(): void; reconnect(slot: ConnectionSlot): void;
  open(entry: CatalogCard, action: 'open' | 'play' | 'series'): void;
  shelf(section: 'movie' | 'series' | 'resume' | 'next'): void;
  live?(): void; music?(): void; photos?(): void; books?(): void; downloads?(): void;
  folders?(): void; catalog: boolean; personal: boolean;
  groups: readonly ConnectionSlot[]; group(slotId: string): void;
};
function rowShape(view: SourceHomeView): SourceCardShape {
  return view === 'poster-cards' ? 'poster' : view === 'square-cards' ? 'square' : view === 'list' ? 'list' : 'landscape';
}

type Destination = { icon: IconName; label: string; press(): void };
function Rail({ items, reduced }: { items: Destination[]; reduced: boolean }) {
  // The compact player shortens the rail. Android's geometric search can
  // then choose a card in the adjacent shelf while stepping down the menu.
  const order = items.map(item => item.icon).join(',');
  const buttons = useMemo(() => order.split(',').map(() => createRef<PressableInstance>()), [order]);
  const [targets, setTargets] = useState<(number | undefined)[]>([]);
  useLayoutEffect(() => {
    if (Platform.OS === 'android') setTargets(buttons.map(button => findNodeHandle(button.current) ?? undefined));
  }, [buttons]);
  const opacity = useRef(new Animated.Value(0)).current, movement = useRef(new Animated.Value(-32)).current;
  const [focusedIcon, setFocusedIcon] = useState<IconName>(), leaving = useRef<number | undefined>(undefined);
  const position = items.findIndex(item => item.icon === focusedIcon);
  const expanded = position >= 0;
  useEffect(() => {
    const animation = Animated.parallel([
      Animated.timing(opacity, { toValue: expanded ? 1 : 0, duration: reduced ? 0 : 200, useNativeDriver: true }),
      Animated.timing(movement, { toValue: expanded ? 0 : -32, duration: reduced ? 0 : 380, useNativeDriver: true }),
    ]);
    animation.start();
    return () => animation.stop();
  }, [expanded, reduced, opacity, movement]);
  useEffect(() => () => { if (leaving.current !== undefined) cancelAnimationFrame(leaving.current); }, []);
  const style = { opacity, transform: [{ translateX: movement }] };
  // Limit Android's fallback focus search to the menu between its endpoints.
  // Down at the last item must still reach a compact player below the shelf.
  return <TVFocusGuideView autoFocus style={styles.rail}
    trapFocusUp={Platform.OS === 'android' && position > 0}
    trapFocusDown={Platform.OS === 'android' && expanded && position < items.length - 1}>
    <Animated.View pointerEvents="none" style={[styles.backdrop, style]} />
    <View pointerEvents="none" accessible={false} style={styles.railBrand}>
      <TVFolioSymbol size={26} />
      <Animated.Text style={[styles.railLabel, style]} numberOfLines={1}>MediaManager</Animated.Text>
    </View>
    {items.map((item, index) => <Pressable key={item.icon} ref={buttons[index]} accessibilityRole="button" accessibilityLabel={item.label}
      nextFocusUp={targets[index - 1]} nextFocusDown={targets[index + 1]}
      onFocus={() => { if (leaving.current !== undefined) cancelAnimationFrame(leaving.current); setFocusedIcon(item.icon); }}
      onBlur={() => { leaving.current = requestAnimationFrame(() => setFocusedIcon(current => current === item.icon ? undefined : current)); }}
      style={({ focused }) => [styles.railButton, focused && { backgroundColor: '#242426' }, focused && styles.focused]}
      onPress={item.press}>
      <Icon name={item.icon} color="#f5f5f7" />
      <Animated.Text style={[styles.railLabel, style]} numberOfLines={1}>{item.label}</Animated.Text>
    </Pressable>)}
  </TVFocusGuideView>;
}

function Spotlight({ items, preview, actions }: { items: CatalogCard[]; preview?: CatalogCard; actions: TVCardActions }) {
  const t = useMessages(), [index, select] = useState(0);
  const value = preview ?? items[index] ?? items[0]!, { card } = value;
  const url = card.backdropUrl ?? card.thumbUrl ?? card.posterUrl;
  return <View style={styles.hero}>
    {url && <Image source={{ uri: url }} accessible={false} resizeMode="cover" style={StyleSheet.absoluteFill} />}
    <View className="bg-black/70 self-stretch p-6 gap-3">
      <Text numberOfLines={2} className="text-ink text-4xl font-semibold">{mediaHeading(card).text}</Text>
      {!!card.overview && <Text numberOfLines={3} className="text-ink text-xl">{card.overview}</Text>}
      <View className="flex-row gap-3">
        {card.playable && <Action primary label={t('common:play')} press={() => actions.select(value, 'play')} />}
        <Action label={t(cardOpenLabel(card))} press={() => actions.select(value, 'open')} />
        {items.length > 1 && <>
          <Action label={t('home:previous')} press={() => select((index + items.length - 1) % items.length)} />
          <Action label={t('home:next')} press={() => select((index + 1) % items.length)} />
        </>}
      </View>
    </View>
  </View>;
}

function TVCardMenu({ entry, actions, hub, home, lists, editMetadata, close }: {
  editMetadata: Props['editMetadata'];
  entry: CatalogCard; actions: TVCardActions; hub: Props['hub']; lists: Props['lists']; home: LibraryHome; close(): void;
}) {
  const { slot, card } = entry, t = useMessages();
  const title = mediaHeading(card).text;
  const edit = editMetadata(slot.slotId, card.metadataPage, title, card.metadataPageLabel);
  const [confirm, ask] = useState(false), [busy, setBusy] = useState(false), [error, failed] = useState(false);
  async function save(remove: boolean) {
    if (busy) return;
    setBusy(true); failed(false);
    try {
      if (remove) await hub.hideFromResume(slot.slotId, card.id, true);
      else await hub.setPlayed(slot.slotId, card.id, !card.played);
      close(); home.refresh();
    } catch { failed(true); }
    finally { setBusy(false); }
  }
  return <Modal transparent onRequestClose={() => { if (!busy) close(); }}>
    <View className="flex-1 bg-black/70 justify-center items-center">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight style={styles.modal}>
        {confirm ? <Text accessibilityRole="header" className="text-ink text-2xl">{title}</Text>
          : <PanelHeading title={title} disabled={busy} close={close} />}
        {confirm ? <>
          <Text className="text-ink text-lg">{t('home:removeWarning')}</Text>
          <ConfirmationActions label={t('home:removeResume')} busy={busy} cancel={close} confirm={() => void save(true)} />
        </> : <>
          {card.playable && <Action label={t('common:play')} preferred press={() => { close(); actions.select(entry, 'play'); }} />}
          <Action label={t(cardOpenLabel(card))} preferred={!card.playable} press={() => { close(); actions.select(entry, 'open'); }} />
          {entry.musicSources && <TVChoices label={t('library:playableSource')} selected={[slot.slotId]}
            choices={accountChoices(entry.musicSources.map(item => item.slot))} disabled={busy} choose={id => {
              const target = musicSource(entry, id);
              if (target) { close(); actions.select(target, target.card.playable ? 'play' : 'open'); }
            }} />}
          {card.seriesId && <Action label={t('home:seriesDetail')} press={() => { close(); actions.select(entry, 'series'); }} />}
          {lists.available(slot.slotId) && canAddToList(card) && <Action label={t('catalog:addToPlaylist')} disabled={busy}
            press={() => { close(); lists.add(slot.slotId, [card.id], title); }} />}
          {card.canAddToCollection && lists.canCollect(slot.slotId) && <Action label={t('catalog:addToCollection')} disabled={busy}
            press={() => { close(); lists.collect(slot.slotId, [card.id], title); }} />}
          {edit && <Action label={card.metadataPageLabel || t('catalog:editMetadata')} disabled={busy} press={() => { close(); edit(); }} />}
          {card.canSetPlayed && <Action label={t(card.played ? 'home:markUnplayed' : 'home:markPlayed')} disabled={busy} press={() => void save(false)} />}
          {card.canHideFromResume && <Action label={t('home:removeResume')} disabled={busy} press={() => ask(true)} />}
        </>}
        {error && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>}
      </TVFocusGuideView>
    </View>
  </Modal>;
}

function Skeleton({ type, width }: { type: SourceHomeView; width: number }) {
  const { count, size, ratio } = televisionGrid(rowShape(type), width);
  return <View className="flex-row" style={styles.row}>
    {Array.from({ length: count }, (_, i) => <View key={i} style={[styles.frame, { width: size, aspectRatio: ratio }]} />)}
  </View>;
}

export function TVHome(props: Props) {
  const { hub, home, location, navigate, merged, insets, live, music, photos, books } = props;
  const t = useMessages();
  const page = location.path.at(-1), width = useWindowDimensions().width - 2 * insets.paddingHorizontal - 72 - 20;
  const search = useRef<SearchVisit>(undefined);
  const catalog = useSearchLibrary(home, hub, location.path.some(route => typeof route === 'object' && route.type === 'search'));
  const [photo, viewPhoto] = useState<CatalogCard>();
  const [reduced, reduce] = useState(true), [preview, show] = useState<CatalogCard>(), [menu, setMenu] = useState<CatalogCard>();
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(reduce);
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', reduce);
    return () => { clearTimeout(pending.current); subscription.remove(); };
  }, []);
  useEffect(() => { setMenu(undefined); show(undefined); clearTimeout(pending.current); }, [home.key, home.template?.model.revision, page]);
  const push = (value: Page) => navigate({ path: [...location.path, value] });
  const actions: TVCardActions = {
    preferredRef: props.preferredRef, sourceName: home.sourceName, merged, width, reduced, selection: location.selection, menu: setMenu,
    showSourceBadges: home.sourceBadges.loaded && home.sourceBadges.value === 'true',
    select(entry, action) {
      if (props.busy) return;
      if (entry.card.kind === 'photo') { viewPhoto(entry); return; }
      if (entry.card.kind === 'library') {
        const view = home.views.find(item => item.slot.slotId === entry.slot.slotId && item.view.id === entry.card.id);
        if (view?.view.kind === 'live-tv' && live) live();
        else if (view) push({ type: 'library', viewId: view.view.id, slotId: view.slot.slotId });
        return;
      }
      const target = catalogTarget(entry, catalog.views, typeof page === 'object' ? page : undefined);
      if (target) { push(target); return; }
      navigate({ ...location, selection: cardKey(entry), search: search.current });
      props.open(entry, action);
    },
    preview(entry) {
      clearTimeout(pending.current);
      if (!entry || !home.accounts.find(account => account.slot.slotId === entry.slot.slotId)?.model.settings.enableFocusPreviews ||
          entry.card.spoilerHidden || !(entry.card.thumbUrl || entry.card.backdropUrl)) { show(undefined); return; }
      pending.current = setTimeout(() => show(entry), 350);
    },
  };
  const nav: Destination[] = [
    { label: t('home:home'), icon: 'home', press: () => navigate({ path: [] }) },
  ];
  if (props.catalog) nav.push({ label: t('home:library'), icon: 'library', press: () => navigate({ path: ['libraries'] }) });
  if (props.catalog || home.scope.slots.some(slot => slot.capabilities.includes('search'))) nav.push({ label: t('library:search'), icon: 'search',
    press: () => navigate({ path: [{ type: 'search' }] }) });
  if (live) nav.push({ label: t('library:liveTv'), icon: 'tv', press: live });
  if (props.downloads) nav.push({ label: t('library:downloads'), icon: 'download', press: props.downloads });
  nav.push({ label: t('home:files'), icon: 'folder', press: props.files }, { label: t('library:sources'), icon: 'user', press: props.sources });
  if (home.template) nav.push({ label: t('home:customize'), icon: 'settings', press: () => navigate({ path: ['settings'] }) });
  const visible = home.rows.filter(row => row.section.kind !== 'downloads' || props.downloads);
  const spotlight = visible[0]?.section.viewType === 'spotlight' ? visible[0] : undefined;
  const candidates = spotlight?.entries ?? (home.hero.value === 'true' ? visible.flatMap(row => row.entries).filter(({ card }) =>
    !card.spoilerHidden && !!(card.backdropUrl || card.thumbUrl) && ['movie', 'series', 'episode', 'video'].includes(card.kind)) : []);
  const first = visible.find(item => item.entries.length && item.section.viewType !== 'spotlight');
  if (photo) return <TVPhotoLightbox first={cardKey(photo)} feed={homePhotos(hub, home, photo)} close={key => {
    navigate({ ...location, selection: key }); viewPhoto(undefined);
  }} />;
  return <View className="flex-1 flex-row gap-5" style={insets}>
    <Rail items={nav} reduced={reduced} />
    <View className="flex-1 gap-3">
      {!!props.message && <Text accessibilityRole="alert" className="text-red-200 text-lg">{props.message}</Text>}
      {home.failed.map(slot => home.scope.locked?.includes(slot.slotId) ? <View key={slot.slotId} className="flex-row items-center gap-3">
        <Text className="flex-1 text-secondary text-lg">{[slot.serverName, slot.username, t('library:profileLocked')].filter(Boolean).join(' · ')}</Text>
        <Action label={t('library:unlockProfile')} press={() => props.reconnect(slot)} />
      </View> : <View key={slot.slotId} className="flex-row items-center gap-3">
        <Text className="flex-1 text-secondary text-lg">{slot.error === 'unauthorized' ? home.sourceName(slot) + ' · ' + t('library:expired') :
          slot.error === 'identity-mismatch' ? home.sourceName(slot) + ' · ' + t('library:differentIdentity') :
          slot.error === 'forbidden' ? home.sourceName(slot) + ' · ' + t('library:forbidden') :
          t('library:sourceUnavailable', { names: home.sourceName(slot) })}</Text>
        {slot.error !== 'unauthorized' && !home.scope.accessFailures?.[slot.slotId] && <Action label={t('home:retry')} press={props.retry} />}
        <Action label={t('home:reconnect')} press={() => props.reconnect(slot)} />
      </View>)}
      {page === 'settings' ? home.template && <TVHomeSettings hub={hub} home={home} localePrefs={props.localePrefs} close={() => navigate({ path: [] })} />
        : page === 'libraries' ? <ScrollView contentContainerStyle={{ gap: 16, padding: 8 }}>
          <Text accessibilityRole="header" className="text-ink text-4xl">{t('home:library')}</Text>
          {merged && <View className="flex-row flex-wrap gap-3">
            {[...new Set(home.views.map(item => item.view.kind))].map(kind => <Action key={kind} label={t(`catalog:${kind}` as const)}
              press={() => kind === 'live-tv' && live ? live() : push({ type: 'category', kind })} />)}
          </View>}
          {home.accounts.map(({ slot, model }) => <View key={slot.slotId} className="gap-3">
            <Text className="text-ink text-xl">{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</Text>
            <View className="flex-row flex-wrap gap-3">
              {model.playlists && <Action label={t('catalog:playlistTitle')} press={() => props.lists.push({ slot: slot.slotId })} />}
              {model.collectionEditing && <Action label={t('catalog:collections')} press={() => props.lists.push({ slot: slot.slotId, collection: true })} />}
              {model.library.views.map(view => <Action key={view.id} label={view.name} press={() =>
                view.kind === 'live-tv' && live ? live() : push({ type: 'library', viewId: view.id, slotId: slot.slotId })} />)}
            </View>
          </View>)}
          <View className="flex-row flex-wrap gap-3">
            <Action label={t('library:allMovies')} press={() => props.shelf('movie')} />
            <Action label={t('library:shows')} press={() => props.shelf('series')} />
            {props.personal && <Action label={t('library:continueWatching')} press={() => props.shelf('resume')} />}
            {props.personal && <Action label={t('library:nextUp')} press={() => props.shelf('next')} />}
            {props.folders && <Action icon="folder" label={t('library:serverFiles')} press={props.folders} />}
          </View>
        </ScrollView> : page ? <TVCatalog key={JSON.stringify(page)} route={page} home={catalog} hub={hub} plugins={props.plugins} actions={actions} insets={insets}
          visit={search} restore={location.search} visitFolder={next => navigate({ path: folderPath(location.path, next) })} />
        : <ScrollView contentContainerStyle={{ gap: 12, paddingVertical: 8 }}>
          {!!candidates.length && <Spotlight items={candidates} preview={preview} actions={actions} />}
          <View className="flex-row flex-wrap gap-3 items-center px-2">
            <Text accessibilityRole="header" className="text-ink text-4xl font-semibold mr-4">{t('home:home')}</Text>
            {music && <Action label={t('library:music')} press={music} />}
            {books && <Action label={t('library:books')} press={books} />}
            {photos && <Action label={t('player:photos')} press={photos} />}
            {props.folders && <Action icon="folder" label={t('library:serverFiles')} preferred={!props.catalog} press={props.folders} />}
            {accountChoices(props.groups).map(({ value, label }) => <Action key={value}
              label={t('library:syncPlay') + (props.groups.length > 1 ? ' · ' + label : '')} press={() => props.group(value)} />)}
          </View>
          {!home.template && home.pending.length > 0 && (home.structure.length ? home.structure : ['tiles', 'landscape-cards'] as const)
            .map((type, i) => <Skeleton key={i} type={type} width={width} />)}
          {home.template && !visible.length && <View className="gap-3">
            <Text className="text-secondary text-lg">{t(home.template.model.home.allDisabled ? 'home:disabled' :
              home.views.length ? 'home:unscanned' : 'home:noViews')}</Text>
            <Action label={t('home:openLibrary')} press={() => push('libraries')} />
          </View>}
          {visible.map(row => {
            const { section, entries } = row, key = row.sources[0]!.key;
            if (section.kind === 'downloads') return props.downloads && <Action key={key} icon="download"
              label={homeSectionTitle(section, t)} press={props.downloads} />;
            if (row.pending.length && !entries.length && !row.failed.length) return <Skeleton key={key} type={section.viewType} width={width} />;
            if (row === spotlight && !row.failed.length) return null;
            const vertical = section.direction === 'vertical' || section.viewType === 'list';
            const categories = section.kind === 'libraries' && merged && homeSlots(home.scope).length > 1
              ? [...mediaCategories(entries, home.views).keys()] : undefined;
            const count = categories?.length ?? entries.length;
            const tiles = !!categories || section.viewType === 'tiles' || section.viewType === 'buttons';
            const columns = tileColumns(tiles ? count + Number(!!row.more.length) : 0, width, true);
            const tileWidth = (index: number) => (width - 16 + 20) / columns[index]! - 20;
            return <View key={key}>
              <Text className="text-ink text-2xl font-semibold px-2" numberOfLines={1}>
                {homeSectionTitle(section, t)}
              </Text>
              {section.kind === 'information' ? <Text className="text-secondary text-xl">{section.text}</Text> :
                section.viewType === 'spotlight' && entries.length ? <Spotlight items={entries} actions={actions} /> :
                <ScrollView horizontal={!vertical && !tiles} scrollEnabled={!vertical && !tiles} contentContainerStyle={[styles.row,
                  (vertical || tiles) && { flexDirection: 'row', flexWrap: 'wrap' }]}>
                  {categories ? categories.map((kind, index) => <View key={kind} style={{ width: tileWidth(index) }}>
                    <Action label={t(`catalog:${kind}` as const)} preferred={row === first && index === 0}
                      press={() => kind === 'live-tv' && live ? live() : push({ type: 'category', kind })} />
                  </View>) : entries.map((entry, index) => <TVCard key={cardKey(entry)} entry={entry} actions={actions} shape={rowShape(section.viewType)}
                    tileWidth={tiles ? tileWidth(index) : undefined} first={row === first && index === 0} />)}
                  {!!row.more.length && <View style={tiles ? { width: tileWidth(count) } : undefined}>
                    <Action label={t('home:more')} press={() => row.more.forEach(home.request)} /></View>}
                </ScrollView>}
              {row.failed.map(source => <Action key={source.key} label={t('common:retry') + ' · ' + home.sourceName(source.slot)} press={() => home.request(source)} />)}
            </View>;
          })}
        </ScrollView>}
    </View>
    {menu && <TVCardMenu lists={props.lists} editMetadata={props.editMetadata} entry={menu} actions={actions} hub={hub} home={home} close={() => setMenu(undefined)} />}
  </View>;
}
