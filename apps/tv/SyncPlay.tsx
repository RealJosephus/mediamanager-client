import { useEffect, useMemo, useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { useMessages } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import type { GroupPlayback, SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { syncStateLabel, useRoomHandle, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles';
import { Action } from './Action';
import { openTvGroup } from './group-connection';
import type { openLibrary } from './library';
import { VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';
import { libraryCommentMedia } from './danmaku-media';

type Props = { hub: Awaited<ReturnType<typeof openLibrary>>; slot: ConnectionSlot; seed?: LibraryMovie;
  insets: { paddingHorizontal: number; paddingVertical: number }; close(): void };

export function SyncPlay(props: Props) {
  const { hub, slot } = props;
  const api = useMemo<SyncLibraryView>(() => ({
    open: id => openTvGroup(hub, id), details: (id, slotId) => hub.details(id, undefined, slotId),
    search: (term, offset, slotId) => hub.browse(term, offset, false, slotId),
  }), [hub]);
  const room = useRoomHandle(api, slot.slotId);
  return room && <GroupView {...props} api={api} room={room} />;
}

function GroupView({ hub, slot, seed, insets, close, api, room }: Props & { api: SyncLibraryView; room: SyncPlayRoom }) {
  const t = useMessages(), view = useSyncPlayView(room, api, seed);
  const { state, movie } = view;
  const inputStyle = 'bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl';
  return <View style={insets} className="flex-1 gap-2 bg-canvas">
    <View className="flex-row items-center gap-3">
      <Text accessibilityRole="header" className="flex-1 text-ink text-3xl">{state.group?.name || t('library:syncPlay')}</Text>
      <Text className="text-secondary text-lg">{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</Text>
      <Action label={t('common:close')} press={close} />
    </View>
    <ScrollView style={state.playback && movie ? { maxHeight: '40%' } : undefined} contentContainerStyle={{ gap: 8, padding: 3 }}>
      {view.error && <Text accessibilityRole="alert" className="text-ink text-lg">{t(view.error)}</Text>}
      {state.rejoinId && <Text className="text-ink text-lg">{t('library:groupReconnect')}</Text>}
      {!state.connected && <Text className="text-secondary text-lg">{t('library:groupDisconnected')}</Text>}
      {state.pending && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {!state.group && state.connected && !state.pending && <>
        {state.rejoinId && <Action label={t('library:groupRejoin')} preferred press={() => void room.join(state.rejoinId!)} />}
        {view.canCreate && <>
          <TextInput className={inputStyle} accessibilityLabel={t('library:groupName')} placeholder={t('library:groupName')}
            value={view.name} maxLength={200} onChangeText={view.setName} onSubmitEditing={() => { if (view.name.trim()) void room.create(view.name.trim()); }} />
          {!!view.name.trim() && <Action label={t('library:groupCreate')} press={() => void room.create(view.name.trim())} />}
        </>}
        <Action label={t('library:groupRefresh')} press={view.refresh} />
        {!view.groups.length && <Text className="text-secondary text-lg">{t('library:groupEmpty')}</Text>}
        {view.groups.map(group => <Action key={group.groupId} label={t('library:groupJoin', { name: group.name })} press={() => void room.join(group.groupId)} />)}
      </>}
      {state.group && <>
        <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(syncStateLabel[state.group.state])}</Text>
        <Text className="text-ink text-lg">{t('library:groupMembers')} · {state.group.participants.join(', ')}</Text>
        <Action label={t('library:groupLeave')} press={() => void room.leave().catch(() => {})} />
        <Text className="text-ink text-xl">{t('player:queue')}</Text>
        {state.entries.length > 0 && <View className="flex-row flex-wrap gap-2">
          <Action label={t(view.repeatLabel)} press={view.cycleRepeat} />
          <Action label={t('library:groupShuffle')} checked={state.shuffled} toggle press={() => view.send({ type: 'shuffle', enabled: !state.shuffled })} />
          <Action label={t('library:groupWaitForMe')} checked={!state.ignoreWait} toggle press={() => view.send({ type: 'ignoreWait', enabled: !state.ignoreWait })} />
        </View>}
        {view.visibleEntries.map((entry, index) => <View key={entry.queueId} className="flex-row flex-wrap gap-2">
          <Action label={view.title(entry) ?? t('library:groupQueueItem', { number: index + 1 })} checked={entry.queueId === state.currentId}
            press={() => view.send({ type: 'select', queueId: entry.queueId })} />
          {index > 0 && <Action label={t('library:moveUp')} press={() => view.send({ type: 'move', queueId: entry.queueId, index: index - 1 })} />}
          {index < state.entries.length - 1 && <Action label={t('library:moveDown')} press={() => view.send({ type: 'move', queueId: entry.queueId, index: index + 1 })} />}
          <Action label={t('library:groupRemove')} press={() => view.send({ type: 'remove', queueId: entry.queueId })} />
        </View>)}
        {view.moreQueue && <Action label={t('library:loadMore')} press={view.showMoreQueue} />}
        {seed?.slotId === slot.slotId && <Action label={t('library:groupAdd', { name: seed.title })} press={() => view.add(seed)} />}
        <TextInput className={inputStyle} accessibilityLabel={t('library:searchMovies')} placeholder={t('library:searchMovies')}
          value={view.term} onChangeText={view.setTerm} onSubmitEditing={() => void view.search()} />
        <Action label={t('library:search')} press={() => void view.search()} />
        {view.results?.entries.map(entry => <Action key={entry.id} label={t('library:groupAdd', { name: entry.title })} press={() => view.add(entry)} />)}
        {view.results?.next != null && <Action label={t('library:loadMore')} press={() => void view.search(view.results!.next!)} />}
      </>}
    </ScrollView>
    {state.playback && movie && <GroupVideo key={state.playback.revision} hub={hub} movie={movie} group={state.playback} insets={insets} />}
  </View>;
}

function GroupVideo({ hub, movie, group, insets }: Pick<Props, 'hub' | 'insets'> & { movie: LibraryMovie; group: GroupPlayback }) {
  useForegroundPlayback(true);
  const [network, setNetwork] = useState<NetworkPlayback>();
  useEffect(() => {
    let active = true, started = false, lastReport = 0;
    let stream: LibraryStream | undefined, previous: PlaybackState | undefined;
    let reporting = Promise.resolve();
    const stop = (current: LibraryStream) => reporting.then(() =>
      hub.update(current.id, 'stop', previous?.ended ? previous.duration : previous?.time ?? group.position,
        previous?.paused ?? true, undefined, previous?.ended)).catch(() => {});
    void hub.prepare(movie.id, group.position, ['application/vnd.apple.mpegurl'], true, {
      slotId: movie.slotId, mediaSourceId: movie.versionId, directVideoProfiles: nativeDirectVideoProfiles, watchItem: movie,
    }).then(current => {
      if (!active || !group.active) { void stop(current); return; }
      stream = current;
      setNetwork({ stream: current, refreshStream: hub.refreshStream, position: group.position, group, failed: () => group.failed(), comments: libraryCommentMedia(hub, movie),
        segments: current.mediaSourceId === movie.versionId ? movie.segments : undefined,
        timelinePreview: current.mediaSourceId === movie.versionId ? movie.timelinePreview : undefined,
        observe(state, tracks) {
          if (!active) return;
          const now = Date.now(), changed = state.paused !== previous?.paused || Math.abs(state.time - (previous?.time ?? 0)) > 1;
          previous = state;
          if (started && !changed && now - lastReport < 10000) return;
          const event = started ? 'progress' : 'start';
          started = true; lastReport = now;
          reporting = reporting.then(async () => hub.update(current.id, event, state.time, state.paused, await tracks().catch(() => undefined)))
            .catch(() => { if (active) group.failed(); });
        } });
    }).catch(() => { if (active) group.failed(); });
    return () => { active = false; if (stream) void stop(stream); };
  }, [hub, group, movie]);
  return network && <VideoPlayer item={{ uri: network.stream.url, name: movie.title }} network={network} insets={insets}
    close={() => void group.request({ type: 'stop' }).catch(() => {})} />;
}
