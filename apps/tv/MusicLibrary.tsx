import { musicShelves, musicShelfLabel, useMusicLibrary, type MusicLibraryApi } from '@mediamanager/app-state/music';
import { musicProfiles, useMusicPlayback } from '@mediamanager/app-state/music-playback';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useMemo, useRef } from 'react';
import { BackHandler, Image, Pressable, Text, TextInput, TVFocusGuideView, View } from 'react-native';
import { Action } from './Action';
import { VideoPlayer, type NetworkPlayback } from './VideoPlayer';

type Insets = { paddingHorizontal: number; paddingVertical: number };
export function MusicLibrary({ hub, slots, currentSlot, insets, close }: {
  hub: MusicLibraryApi; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void;
}) {
  const t = useMessages();
  const library = useMusicLibrary(hub, slots, currentSlot);
  const { current, route } = library;
  const player = useMusicPlayback(hub, musicProfiles, current, library.ended);
  const { output } = player;
  const network = useMemo<NetworkPlayback | undefined>(() => output && ({
    stream: output.stream, position: 0, audioOnly: true, failed: output.failed, observe: state => output.observe(state),
  }), [output]);
  const back = library.nested ? library.back : close;
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    return () => subscription.remove();
  }, []);

  return <View className="flex-1 bg-canvas gap-3" style={insets}>
    <View className="flex-row items-center gap-3">
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>
        {route.album?.title ?? route.artist?.title ?? t('library:music')}
      </Text>
      <Action label={t(library.nested ? 'library:musicBack' : 'common:close')} press={back} />
    </View>
    {slots.length > 1 && <View className="flex-row flex-wrap gap-2">{slots.map(slot => <Action key={slot.slotId}
      label={[slot.serverName, slot.username].filter(Boolean).join(' · ')} checked={library.slot.slotId === slot.slotId}
      press={() => library.chooseSource(slot.slotId)} />)}</View>}
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {musicShelves.map(shelf => <Action key={shelf} label={t(musicShelfLabel[shelf]) + (shelf === 'queue' && library.count ? ' (' + library.count + ')' : '')}
        checked={route.shelf === shelf} press={() => library.chooseShelf(shelf)} />)}
    </TVFocusGuideView>
    {!route.album && !library.queueView && <View className="flex-row items-center gap-3">
      <TextInput className="flex-1 bg-stage text-ink rounded-lg px-4 py-2 text-xl" accessibilityLabel={t('library:search')}
        value={library.draft} onChangeText={library.setDraft} onSubmitEditing={library.search} />
      <Action label={t('library:search')} press={library.search} />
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
        const detail = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
          ? [item.artist, !route.album && item.albumTitle, item.duration > 0 && formatPlaybackTime(item.duration)] : [];
        const subtitle = detail.filter(Boolean).join(' · ');
        const trackNumber = route.album && item.kind === 'track' ? item.trackNumber : undefined;
        return <View>
          {disc !== undefined && <Text accessibilityRole="header" className="text-ink text-xl py-1">{t('library:musicDisc', { number: disc })}</Text>}
          <View className="flex-row items-center gap-3">
            <Pressable focusable={target === 'Cell'} accessibilityRole="button" onPress={() => library.open(item)}
              accessibilityLabel={[trackNumber?.toString(), item.title, subtitle].filter(Boolean).join(' · ')}
              accessibilityState={{ selected: queueId !== undefined && queueId === current?.key }}
              className="flex-1 flex-row gap-3 items-center p-2 rounded-lg border-2 border-transparent focus:border-white">
              {target === 'Cell' && item.kind !== 'track' && item.posterUrl && <Image source={{ uri: item.posterUrl }}
                style={{ width: 48, height: 48, borderRadius: item.kind === 'artist' ? 24 : 8 }} />}
              {trackNumber !== undefined && <Text className="text-secondary text-lg">{trackNumber}</Text>}
              <View className="flex-1">
                <Text className="text-ink text-xl" numberOfLines={1}>{item.title}</Text>
                {!!subtitle && <Text className="text-secondary text-lg" numberOfLines={1}>{subtitle}</Text>}
              </View>
            </Pressable>
            {target === 'Cell' && item.kind === 'track' && <Action label={t(queueId === undefined ? 'library:queueTrack' : 'library:removeTrack')}
              press={() => queueId === undefined ? library.enqueue([item]) : library.remove(queueId)} />}
          </View>
        </View>;
      }} />
    {current && <View className="rounded-lg bg-stage p-3 gap-2">
      <Text className="text-ink text-xl" numberOfLines={1}>{[current.track.title, current.track.artist].filter(Boolean).join(' · ')}</Text>
      {network && <VideoPlayer key={network.stream.id} item={{ uri: network.stream.url, name: current.track.title }}
        network={network} insets={insets} close={library.stop} />}
      {player.failed && <View className="flex-row items-center gap-3">
        <Text accessibilityRole="alert" className="text-osd">{t('player:playbackFailed')}</Text>
        <Action label={t('common:retry')} press={player.retry} />
      </View>}
      {player.reportError && <Text accessibilityRole="alert" className="text-osd">{t('library:reportError')}</Text>}
      <View className="flex-row items-center gap-3">
        {library.previous && <Action label={t('library:previousTrack')} press={() => library.step(current.key, -1)} />}
        {library.next && <Action label={t('library:nextTrack')} press={() => library.step(current.key, 1)} />}
        <Action label={t('player:stop')} press={library.stop} />
      </View>
    </View>}
  </View>;
}
