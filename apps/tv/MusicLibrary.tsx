import { accountChoices } from '@mediamanager/app-state/accounts';
import type { EditMetadata } from '@mediamanager/app-state/admin';
import { colors } from '@mediamanager/design-tokens';
import type { useListNavigation } from '@mediamanager/app-state/playlists';
import type { CatalogCard } from '@mediamanager/app-state/home';
import { musicShelfLabel, useMusicCasting, useMusicLibrary, useMusicMix, useMusicTarget, type MusicLibraryApi } from '@mediamanager/app-state/music';
import type { PlaybackController } from '@mediamanager/app-state/device-playback';
import { musicGainDb, musicProfiles, useMusicListening, useReceiverListening, type MusicOutput } from '@mediamanager/app-state/music-playback';
import type { ReceivedAudio } from '@mediamanager/app-state/playback-receiver';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { skipSeconds } from '@mediamanager/host-core/player-osd';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { Text } from './LocalizedText';
import { AppState, BackHandler, Image, Pressable, ScrollView, TVFocusGuideView, View, type PressableInstance } from 'react-native';
import { Action, BrowseSearch, CatalogTabs, LibraryHeading, NavigationAction, PageFooter, Reorder, RetryNotice, useFocusTarget } from './Action';
import { Modal, type FocusButton } from './LocalizedModal';
import { TVTimeline } from './TVTimeline';
import { TVPlaybackDevices } from './TVPlaybackDevices';
import { styles } from './TVCard';
import { Icon } from './Icon';
import { VideoPlayer, type NetworkPlayback } from './VideoPlayer';
import { MusicLyrics } from './MusicLyrics';

type Insets = { paddingHorizontal: number; paddingVertical: number };
function useMusicNetwork(output: MusicOutput | undefined, entry: ReceivedAudio['entry'] | undefined, clip?: ReceivedAudio) {
  const track = entry?.track;
  // Quality switches and recovery can replace the whole native surface. Keep
  // listening settings for this queue, separately from a receiver or a book.
  const audioLevels = useMemo<NonNullable<NetworkPlayback['audioLevels']>>(
    () => ({ saved: clip?.receiver.savedSound() }), [entry?.slotId, !!track?.isAudiobook, clip?.receiver]);
  return useMemo<NetworkPlayback | undefined>(() => output && ({
    stream: output.stream, position: output.startTime, paused: output.paused, audioOnly: true, failed: output.failed,
    gainDb: track ? musicGainDb(track) : 0, advance: output.advance, chapters: track?.chapters,
    trackDuration: track?.duration, reposition: output.reposition,
    async switchStream(change) { if (change.qualityId !== undefined) output.selectQuality(change.qualityId); },
    audioLevels, get levels() { return audioLevels.saved; },
    bindTransport: clip ? receive => clip.attach({ apply: receive }) : undefined,
    observe(state) {
      clip?.updateLevels(state.levels);
      output.observe(state);
    },
  }), [output, track, clip, audioLevels]);
}

// A restored queue has a saved cue but no decoder. Preview and commit changes
// to that cue without negotiating a stream or starting playback.
function SuspendedTrack({ library, expanded }: { library: ReturnType<typeof useMusicLibrary>; expanded: boolean }) {
  const t = useMessages(), { current, controls, position } = library;
  const play = useRef<FocusButton | null>(null);
  const [down, attach] = useFocusTarget();
  const [up, anchor] = useState<number>();
  const attachPlay = useCallback((button: PressableInstance | null) => {
    play.current = button;
    attach(button);
  }, [attach]);
  const returnFocus = useCallback(() => requestAnimationFrame(() => play.current?.requestTVFocus?.()), []);
  if (!current) return null;
  const { duration, chapters } = current.track;
  return <>
    {expanded && <View className="flex-row items-center gap-3 ps-2 z-10">
      {duration > 0 && Number.isFinite(duration) && <TVTimeline time={position} duration={duration} chapters={chapters}
        audioOnly seekable back={skipSeconds} forward={skipSeconds} down={down} onAnchor={anchor}
        seek={controls.seekWhileSuspended} returnFocus={returnFocus} />}
      <Text className="text-osd text-lg px-2 py-1">{formatPlaybackTime(position)} / {formatPlaybackTime(duration || NaN)}</Text>
    </View>}
    <View className="flex-row items-center">
      <Action ref={attachPlay} nextFocusUp={up} label={t('common:play')} press={() => controls.select(current.key)} />
    </View>
  </>;
}

export function TVReceivedMusic({ hub, clip, current, clear, insets, leave, status, retry }: {
  hub: MusicLibraryApi; clip: ReceivedAudio; current(): boolean; clear(): void; insets: Insets; leave(): void;
  status?: string; retry?: () => void;
}) {
  const t = useMessages();
  const { player, previous, next, stop, readingLyrics, openLyrics, closeLyrics, lyrics } =
    useReceiverListening(hub, musicProfiles, clip, current, clear);
  const { track } = clip.entry;
  const network = useMusicNetwork(player.output, clip.entry, clip);
  const back = readingLyrics ? closeLyrics : stop;
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, []);
  return <View style={insets} className="flex-1 bg-canvas justify-center gap-4">
    <LibraryHeading back={back} title={track.title} />
    {!!(track.artist || track.albumTitle) && <Text numberOfLines={1} className="text-secondary text-xl">
      {[track.artist, track.albumTitle].filter(Boolean).join(' · ')}</Text>}
    {status && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{status}</Text>}
    {retry && <Action label={t('common:retry')} press={retry} />}
    <View className={readingLyrics ? 'flex-1 rounded-lg bg-stage p-4 gap-3' : 'rounded-lg bg-stage p-4 gap-3'}>
      <Text className="text-secondary text-lg">{t('player:queue')} · {clip.queue.index + 1} / {clip.queue.entries.length}</Text>
      {network && <VideoPlayer key={player.output?.decoderId} item={{ uri: network.stream.url, name: track.title }}
        network={network} insets={insets} close={stop} previousInPlaylist={previous} nextInPlaylist={next}
        audioContent={readingLyrics ? (time, seek) => <MusicLyrics lyrics={lyrics} time={time} seek={seek} /> : undefined} />}
      {!network && !player.failed && <Text className="text-secondary text-xl">{t('library:loading')}</Text>}
      {player.failed && <RetryNotice error={t(player.failed === 'playback-limit' ? 'library:playbackLimit' : 'player:playbackFailed')}
        loading={false} retry={player.retry} />}
      {player.reportError && <Text accessibilityRole="alert" className="text-osd">{t('library:reportError')}</Text>}
      <View className="flex-row flex-wrap items-center gap-3">
        {previous && <Action label={t('library:previousTrack')} press={previous} />}
        {next && <Action label={t('library:nextTrack')} press={next} />}
        <Action label={t('player:stop')} press={stop} />
        {!track.isAudiobook && <Action label={readingLyrics ? t('common:close') : t('library:lyrics')}
          press={readingLyrics ? closeLyrics : openLyrics} />}
        <Action label={t('library:stopReceiver')} press={leave} />
      </View>
    </View>
  </View>;
}

export function MusicLibrary({ hub, lists, target, consumed, slots, currentSlot, insets, expanded, expand, occupied, compactTitle, editMetadata, editing }: {
  editMetadata: EditMetadata; editing: boolean;
  lists: ReturnType<typeof useListNavigation>; target?: CatalogCard; consumed(): void;
  hub: MusicLibraryApi & PlaybackController; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets;
  compactTitle: Ref<PressableInstance>;
  expanded: boolean; expand(value: boolean): void; occupied: boolean;
}) {
  const t = useMessages();
  const library = useMusicLibrary(hub, slots, currentSlot, expanded, editing);
  useMusicTarget(library, slots, expanded, target, consumed);
  const { current, route } = library;
  const listening = useMusicListening(hub, musicProfiles, library, expanded, expand, occupied);
  const { player, readingLyrics } = listening;
  const { output } = player;
  const network = useMusicNetwork(output, current);
  const previous = current && library.previous ? () => library.step(current.key, -1) : undefined;
  const next = current && library.next ? () => library.step(current.key, 1) : undefined;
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
      <LibraryHeading back={back} title={readingLyrics ? t('library:lyrics') : route.album?.title ?? route.artist?.title ?? route.genre?.title ?? t('library:music')} />
      {library.storageError && <RetryNotice error={t(library.storageError)} loading={library.retryingStorage} retry={library.retryStorage} />}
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
        previousInPlaylist={previous} nextInPlaylist={next}
        network={network} sleep={{ selected: library.sleep?.preset ?? 0, select: library.controls.setSleep }} insets={insets} close={library.stop} compactAudio={!expanded}
        audioContent={readingLyrics ? (time, seek) => <MusicLyrics lyrics={listening.lyrics} time={time} seek={seek} /> : undefined} />}
      {readingLyrics && !network && <MusicLyrics lyrics={listening.lyrics} time={library.position}
        seek={!library.attached ? library.controls.seekWhileSuspended : undefined} />}
      {!library.attached && <SuspendedTrack key={current.key} library={library} expanded={expanded} />}
      {player.failed && <View className="flex-row items-center gap-3">
        <Text accessibilityRole="alert" className="text-osd">{t(player.failed === 'playback-limit' ? 'library:playbackLimit' : 'player:playbackFailed')}</Text>
        <Action label={t('common:retry')} press={player.retry} />
      </View>}
      {player.reportError && <Text accessibilityRole="alert" className="text-osd">{t('library:reportError')}</Text>}
      <View className="flex-row items-center gap-3">
        {expanded && <Action label={t('library:minimizePlayer')} press={listening.minimize} />}
        {previous && <Action label={t('library:previousTrack')} press={previous} />}
        {next && <Action label={t('library:nextTrack')} press={next} />}
        {expanded && <Action label={t('player:stop')} press={library.stop} />}
        {(!expanded || readingLyrics) && <Action label={t('library:musicQueue') + ' (' + library.count + ')'} press={listening.openQueue} />}
        {!current.track.isAudiobook && !readingLyrics && <Action label={t('library:lyrics')} press={listening.openLyrics} />}
      </View>
    </View>}
    {expanded && library.queueReady && !readingLyrics && <MusicCatalog library={library} slots={slots} lists={lists} editMetadata={editMetadata} devices={hub} />}
    </View>
  </TVFocusGuideView>;
}

function MusicCatalog({ library, slots, lists, editMetadata, devices }: { lists: ReturnType<typeof useListNavigation>; library: ReturnType<typeof useMusicLibrary>;
  devices: PlaybackController;
  slots: readonly ConnectionSlot[]; editMetadata: EditMetadata }) {
  const t = useMessages(), { route } = library;
  const mix = useMusicMix(library);
  const cast = useMusicCasting(library, slots);
  return <>
    {slots.length > 1 && <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={library.slot.slotId === value}
      press={() => library.chooseSource(value)} />)}</View>}
    <CatalogTabs items={library.shelves} selected={route.shelf} select={library.chooseShelf}
      label={shelf => t(musicShelfLabel[shelf]) + (shelf === 'queue' && library.count ? ' (' + library.count + ')' : '')} />
    {!route.album && !library.queueView && <BrowseSearch label={t(library.searchLabel)} draft={library.draft}
      change={library.setDraft} query={route.search} search={library.search} />}
    {library.discs.length > 1 && <View className="flex-row flex-wrap gap-2">
      <Action label={t('library:allDiscs')} checked={library.discNumber === undefined} press={() => library.chooseDisc()} />
      {library.discs.map(number => <Action key={number} label={t('library:musicDisc', { number })}
        checked={library.discNumber === number} press={() => library.chooseDisc(number)} />)}
    </View>}
    {library.visibleTracks.length > 0 && <View className="flex-row flex-wrap gap-3">
      {library.resumeAlbum && <Action primary label={t('home:resume-audio')} press={library.resumeAlbum} />}
      <Action primary={!library.resumeAlbum} label={t(library.resumeAlbum ? 'library:startOver'
        : library.discNumber === undefined ? 'library:playAlbum' : 'library:playDisc')} press={library.playAlbum} />
      <Action label={t(library.discNumber === undefined ? 'library:queueAlbum' : 'library:queueDisc')} press={() => library.enqueue(library.visibleTracks)} />
    </View>}
    <FlashList key={[library.slot.slotId, route.shelf, route.artist?.id, route.album?.id, route.genre?.id, route.search].join(':')}
      initialScrollIndex={library.origin?.index}
      data={library.entries} drawDistance={480} keyExtractor={item => item.kind === 'track' && item.queueId !== undefined ? String(item.queueId) : item.id}
      ListEmptyComponent={library.loading || library.failed || library.canLoadMore ? undefined :
        <Text className="text-secondary text-lg">{t(library.emptyState.title)}</Text>}
      ListFooterComponent={<PageFooter more={library.canLoadMore} loading={library.loading} load={library.loadMore} retry={library.retry}
        error={library.failed ? t(library.canLoadMore ? 'library:moreFailed' : 'library:requestError') : undefined} />}
      renderItem={({ item, index, target }) => {
        const disc = library.discHeading(index);
        const queueId = item.kind === 'track' ? item.queueId : undefined;
        const origin = item.kind === 'track' && item.queueSlot || library.slot.slotId;
        const send = target === 'Cell' && cast.action(item);
        const notice = mix.message(item);
        const edit = target === 'Cell' && queueId === undefined && editMetadata(origin, item.metadataPage, item.title, item.metadataPageLabel);
        const selected = library.isCurrent(item);
        const detail = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
          ? [item.artist, !route.album && item.albumTitle, item.duration > 0 && (!selected && item.isAudiobook && item.position > 0
            ? formatPlaybackTime(item.position) + ' / ' + formatPlaybackTime(item.duration) : formatPlaybackTime(item.duration))] : [];
        const subtitle = detail.filter(Boolean).join(' · ');
        const trackNumber = route.album && item.kind === 'track' ? item.trackNumber : library.queueView ? index + 1 : undefined;
        return <View>
          {disc !== undefined && <Text accessibilityRole="header" className="text-ink text-xl py-1">{t('library:musicDisc', { number: disc })}</Text>}
          <View className="flex-row flex-wrap items-center gap-3">
            <Pressable focusable={target === 'Cell'} hasTVPreferredFocus={target === 'Cell' && index === library.origin?.index}
              accessibilityRole="button" onPress={() => library.open(item)}
              accessibilityLabel={[trackNumber?.toString(), item.title, subtitle].filter(Boolean).join(' · ')}
              accessibilityState={{ selected }}
              className="flex-1 min-w-48 flex-row gap-3 items-center p-2 rounded-lg border-2 border-transparent focus:border-white">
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
            {edit && <Action label={item.metadataPageLabel || t('catalog:editMetadata')} press={edit} />}
            {send && <Action iconOnly icon="tv" label={t('library:cast') + ' · ' + item.title} press={send} />}
            {target === 'Cell' && mix.available(item) && <Action label={t('library:instantMix')} press={() => void mix.start(item)} />}
            {target === 'Cell' && (item.kind === 'album' || item.kind === 'track') && lists.available(origin) &&
              <Action label={t('catalog:addToPlaylist')} press={() => lists.add(origin, [item.id], item.title)} />}
            {target === 'Cell' && item.kind === 'track' && <Action label={t(queueId === undefined ? 'library:queueTrack' : 'library:removeTrack')}
              press={() => queueId === undefined ? library.enqueue([item]) : library.remove(queueId)} />}
          </View>
          {notice && target === 'Cell' && <View className="flex-row items-center gap-3">
            <Text className="flex-1 text-secondary" accessibilityLiveRegion="polite">{t(notice)}</Text>
            {notice === 'library:loading' ? <Action label={t('common:cancel')} press={mix.cancel} />
              : <Action label={t('common:retry')} press={() => void mix.start(item)} />}
          </View>}
        </View>;
      }} />
    {cast.target && <Modal onRequestClose={cast.close} transparent>
      <View className="flex-1 items-center justify-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={[styles.modal, { width: '90%', height: '90%' }]}>
          <View className="flex-row gap-4 items-center">
            <NavigationAction preferred press={cast.close} />
            <Text accessibilityRole="header" className="text-ink text-3xl font-semibold">{t('library:cast')}</Text>
          </View>
          <ScrollView contentContainerStyle={{ gap: 16 }}>
            <TVPlaybackDevices hub={devices} movie={cast.target.selection} tracks={{}} resume={cast.target.resume} server={cast.target.server} />
          </ScrollView>
        </TVFocusGuideView>
      </View>
    </Modal>}
  </>;
}
