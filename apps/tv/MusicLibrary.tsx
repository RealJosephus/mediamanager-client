import { accountChoices } from '@mediamanager/app-state/accounts';
import { colors } from '@mediamanager/design-tokens';
import type { useListNavigation } from '@mediamanager/app-state/playlists';
import type { CatalogCard } from '@mediamanager/app-state/home';
import { musicShelfLabel, useMusicLibrary, type MusicLibraryApi } from '@mediamanager/app-state/music';
import { musicGainDb, musicProfiles, useMusicListening } from '@mediamanager/app-state/music-playback';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useMemo, useRef, type Ref } from 'react';
import { Text } from './LocalizedText';
import { AppState, BackHandler, Image, Pressable, TextInput, TVFocusGuideView, View, type PressableInstance } from 'react-native';
import { Action, CatalogTabs, LibraryHeading, Reorder } from './Action';
import { Icon } from './Icon';
import { VideoPlayer, type NetworkPlayback } from './VideoPlayer';
import { MusicLyrics } from './MusicLyrics';

type Insets = { paddingHorizontal: number; paddingVertical: number };
export function MusicLibrary({ hub, lists, target, consumed, slots, currentSlot, insets, expanded, expand, occupied, compactTitle }: {
  lists: ReturnType<typeof useListNavigation>; target?: CatalogCard; consumed(): void;
  hub: MusicLibraryApi; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets;
  compactTitle: Ref<PressableInstance>;
  expanded: boolean; expand(value: boolean): void; occupied: boolean;
}) {
  const t = useMessages();
  const library = useMusicLibrary(hub, slots, currentSlot, expanded);
  useEffect(() => {
    if (!expanded || !target || !library.queueReady) return;
    if (library.slot.slotId !== target.slot.slotId) {
      if (slots.some(slot => slot.slotId === target.slot.slotId)) library.chooseSource(target.slot.slotId, false);
      else consumed();
      return;
    }
    const { card } = target;
    if (card.kind === 'artist') library.open({ ...card, kind: 'artist' }, target.musicSources);
    else if (card.kind === 'album') library.open({ ...card, kind: 'album' }, target.musicSources);
    else library.enqueue([{ ...card, isAudiobook: card.kind === 'audiobook' }], 0);
    consumed();
  }, [expanded, target, library.slot.slotId, library.queueReady]);
  const { current, route } = library;
  const listening = useMusicListening(hub, musicProfiles, library, expanded, expand, occupied);
  const { player, readingLyrics } = listening;
  const { output } = player;
  const network = useMemo<NetworkPlayback | undefined>(() => output && ({
    stream: output.stream, position: output.startTime, paused: output.paused, audioOnly: true, failed: output.failed,
    gainDb: current ? musicGainDb(current.track) : 0, advance: output.advance, chapters: current?.track.chapters, trackDuration: current?.track.duration, reposition: output.reposition,
    async switchStream(change) { if (change.qualityId !== undefined) output.selectQuality(change.qualityId); },
    observe: state => output.observe(state),
  }), [output, current?.track]);
  const back = readingLyrics ? listening.closeLyrics : library.nested ? library.back : listening.minimize;
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    if (!expanded) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, [expanded]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') library.controls.flush(); else library.controls.checkSleep(); });
    return () => subscription.remove();
  }, [library.controls]);

  if (occupied || (!expanded && !current)) return null;
  // The focusable title must extend under the first poster even on a one-item
  // shelf. A guide around a narrow, centered player can leave no focus path.
  return <TVFocusGuideView autoFocus={!expanded}
    style={expanded ? { flex: 1 } : { alignSelf: 'stretch' }}>
    <View className={expanded ? 'flex-1 bg-canvas gap-3' : 'self-stretch'} style={expanded ? insets : {
    marginHorizontal: insets.paddingHorizontal, marginBottom: insets.paddingVertical,
  }}>
    {expanded && <>
      <LibraryHeading back={back} title={readingLyrics ? t('library:lyrics') : route.album?.title ?? route.artist?.title ?? t('library:music')} />
      {library.storageError && <View className="flex-row items-center gap-3">
        <Text accessibilityRole="alert" className="text-ink">{t('library:musicStorageError')}</Text>
        <Action label={t('common:retry')} press={library.retryStorage} />
      </View>}
      {!library.queueReady && !library.storageError && <Text className="text-secondary">{t('library:loading')}</Text>}
    </>}
    {current && <View className={expanded ? (readingLyrics ? 'flex-1 rounded-lg bg-stage p-3 gap-2' : 'rounded-lg bg-stage p-3 gap-2')
      : 'flex-row flex-wrap justify-center items-center rounded-full bg-stage px-4 py-2 gap-2'}>
      {expanded ? <Text className="text-ink text-xl" numberOfLines={1}>{[current.track.title, current.track.artist].filter(Boolean).join(' · ')}</Text>
        : <Pressable ref={compactTitle} accessibilityRole="button" accessibilityLabel={current.track.title} onPress={() => expand(true)} style={{ flex: 1, minWidth: 100 }}
          className="px-2 py-1 rounded-lg border-2 border-transparent focus:border-white">
          <Text className="text-ink text-lg" numberOfLines={1}>{current.track.title}</Text>
        </Pressable>}
      {network && <VideoPlayer key={output?.decoderId} item={{ uri: network.stream.url, name: current.track.title }}
        network={network} sleep={{ selected: library.sleep?.preset ?? 0, select: library.controls.setSleep }} insets={insets} close={library.stop} compactAudio={!expanded}
        audioContent={readingLyrics ? (time, seek) => <MusicLyrics lyrics={listening.lyrics} time={time} seek={seek} /> : undefined} />}
      {readingLyrics && !network && <MusicLyrics lyrics={listening.lyrics} time={library.position}
        seek={!library.attached ? library.controls.seekWhileSuspended : undefined} />}
      {!library.attached && <View className="flex-row items-center gap-3">
        <Action label={t('common:play')} press={() => library.controls.select(current.key)} />
        {expanded && <Text className="text-osd text-lg">{formatPlaybackTime(library.position)} / {formatPlaybackTime(current.track.duration || NaN)}</Text>}
      </View>}
      {player.failed && <View className="flex-row items-center gap-3">
        <Text accessibilityRole="alert" className="text-osd">{t(player.failed === 'playback-limit' ? 'library:playbackLimit' : 'player:playbackFailed')}</Text>
        <Action label={t('common:retry')} press={player.retry} />
      </View>}
      {player.reportError && <Text accessibilityRole="alert" className="text-osd">{t('library:reportError')}</Text>}
      <View className="flex-row items-center gap-3">
        {expanded && <Action label={t('library:minimizePlayer')} press={listening.minimize} />}
        {library.previous && <Action label={t('library:previousTrack')} press={() => library.step(current.key, -1)} />}
        {library.next && <Action label={t('library:nextTrack')} press={() => library.step(current.key, 1)} />}
        {expanded && <Action label={t('player:stop')} press={library.stop} />}
        {(!expanded || readingLyrics) && <Action label={t('library:musicQueue') + ' (' + library.count + ')'} press={listening.openQueue} />}
        {!current.track.isAudiobook && !readingLyrics && <Action label={t('library:lyrics')} press={listening.openLyrics} />}
      </View>
    </View>}
    {expanded && library.queueReady && !readingLyrics && <MusicCatalog library={library} slots={slots} lists={lists} />}
    </View>
  </TVFocusGuideView>;
}

function MusicCatalog({ library, slots, lists }: { lists: ReturnType<typeof useListNavigation>; library: ReturnType<typeof useMusicLibrary>; slots: readonly ConnectionSlot[] }) {
  const t = useMessages(), { route } = library;
  const search = () => library.search(library.draft);
  return <>
    {slots.length > 1 && <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={library.slot.slotId === value}
      press={() => library.chooseSource(value)} />)}</View>}
    <CatalogTabs items={library.shelves} selected={route.shelf} select={library.chooseShelf}
      label={shelf => t(musicShelfLabel[shelf]) + (shelf === 'queue' && library.count ? ' (' + library.count + ')' : '')} />
    {!route.album && !library.queueView && <View className="flex-row items-center gap-3">
      <TextInput className="flex-1 bg-stage text-ink rounded-lg px-4 py-2 text-xl" accessibilityLabel={t('library:search')}
        value={library.draft} onChangeText={value => {
          library.setDraft(value);
          if (!value && route.search) library.search('');
        }} onSubmitEditing={search} />
      <Action label={t('library:search')} press={search} />
    </View>}
    {library.discs.length > 1 && <View className="flex-row flex-wrap gap-2">
      <Action label={t('library:allDiscs')} checked={library.discNumber === undefined} press={() => library.chooseDisc()} />
      {library.discs.map(number => <Action key={number} label={t('library:musicDisc', { number })}
        checked={library.discNumber === number} press={() => library.chooseDisc(number)} />)}
    </View>}
    {library.visibleTracks.length > 0 && <View className="flex-row gap-3">
      <Action primary label={t(library.discNumber === undefined ? 'library:playAlbum' : 'library:playDisc')} press={() => library.enqueue(library.visibleTracks, 0)} />
      <Action label={t(library.discNumber === undefined ? 'library:queueAlbum' : 'library:queueDisc')} press={() => library.enqueue(library.visibleTracks)} />
    </View>}
    {library.loading && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {library.failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-osd">{t('library:requestError')}</Text>
      <Action label={t('common:retry')} press={library.retry} />
    </View>}
    <FlashList key={[library.slot.slotId, route.shelf, route.artist?.id, route.album?.id, route.search].join(':')}
      data={library.entries} drawDistance={480} keyExtractor={item => item.kind === 'track' && item.queueId !== undefined ? String(item.queueId) : item.id}
      ListEmptyComponent={library.loading || library.failed ? undefined :
        <Text className="text-secondary text-lg">{t(library.queueView ? 'library:musicQueueEmpty' : 'library:musicEmpty')}</Text>}
      ListFooterComponent={library.canLoadMore && !library.loading ? <Action label={t('library:musicLoadMore')} press={library.loadMore} /> : undefined}
      renderItem={({ item, index, target }) => {
        const disc = library.discHeading(index);
        const queueId = item.kind === 'track' ? item.queueId : undefined;
        const origin = item.kind === 'track' && item.queueSlot || library.slot.slotId;
        const selected = library.isCurrent(item);
        const detail = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
          ? [item.artist, !route.album && item.albumTitle, item.duration > 0 && (!selected && item.isAudiobook && item.position > 0
            ? formatPlaybackTime(item.position) + ' / ' + formatPlaybackTime(item.duration) : formatPlaybackTime(item.duration))] : [];
        const subtitle = detail.filter(Boolean).join(' · ');
        const trackNumber = route.album && item.kind === 'track' ? item.trackNumber : library.queueView ? index + 1 : undefined;
        return <View>
          {disc !== undefined && <Text accessibilityRole="header" className="text-ink text-xl py-1">{t('library:musicDisc', { number: disc })}</Text>}
          <View className="flex-row items-center gap-3">
            <Pressable focusable={target === 'Cell'} accessibilityRole="button" onPress={() => library.open(item)}
              accessibilityLabel={[trackNumber?.toString(), item.title, subtitle].filter(Boolean).join(' · ')}
              accessibilityState={{ selected }}
              className="flex-1 flex-row gap-3 items-center p-2 rounded-lg border-2 border-transparent focus:border-white">
              {target === 'Cell' && item.posterUrl && <Image source={{ uri: item.posterUrl }}
                style={{ width: 48, height: 48, borderRadius: item.kind === 'artist' ? 24 : 8 }} />}
              {selected ? <Icon name="volume" size={24} color={colors.dark.ink} /> :
                trackNumber !== undefined && <Text className="text-secondary text-lg">{trackNumber}</Text>}
              <View className="flex-1">
                <Text className="text-ink text-xl" numberOfLines={1}>{item.title}</Text>
                {!!subtitle && <Text className="text-secondary text-lg" numberOfLines={1}>{subtitle}</Text>}
              </View>
            </Pressable>
            {target === 'Cell' && queueId !== undefined && library.count > 1 &&
              <Reorder compact index={index} count={library.count} move={to => library.move(queueId, to)} />}
            {target === 'Cell' && item.kind !== 'artist' && lists.available(origin) &&
              <Action label={t('catalog:addToPlaylist')} press={() => lists.add(origin, [item.id], item.title)} />}
            {target === 'Cell' && item.kind === 'track' && <Action label={t(queueId === undefined ? 'library:queueTrack' : 'library:removeTrack')}
              press={() => queueId === undefined ? library.enqueue([item]) : library.remove(queueId)} />}
          </View>
        </View>;
      }} />
  </>;
}
