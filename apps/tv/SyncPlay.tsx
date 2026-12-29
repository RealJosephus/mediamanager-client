import { useEffect, useState } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, TextInput, View } from 'react-native';
import { useMessages } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { LibraryMovie, LibraryStream } from '@mediamanager/app-state/library';
import { editionFor, playbackFailure, subtitleTrackLabels } from '@mediamanager/app-state/video';
import type { GroupPlayback, SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { syncItemAction, syncStateLabel, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles';
import { Action, LibraryHeading, actionListContent } from './Action';
import type { openLibrary } from './library';
import { VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';
import { libraryCommentMedia } from './danmaku-media';

type Props = { hub: Awaited<ReturnType<typeof openLibrary>>; slot: ConnectionSlot; seed?: LibraryMovie;
  insets: { paddingHorizontal: number; paddingVertical: number }; close(): void; visible: boolean;
  occupied: boolean; api: SyncLibraryView; room: SyncPlayRoom };

export function SyncPlay({ hub, slot, seed, insets, close, api, room, visible, occupied }: Props) {
  const t = useMessages(), view = useSyncPlayView(room, api, visible, seed);
  const { state, movie } = view;
  useEffect(() => {
    if (occupied && state.playback) state.playback.failed();
  }, [occupied, state.playback]);
  const inputStyle = 'bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl';
  return <View style={[insets, !visible && { display: 'none' }]} className="flex-1 gap-2 bg-canvas"
    accessibilityElementsHidden={!visible} importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}>
    <LibraryHeading title={state.group?.name || t('library:syncPlay')} preferred={visible && !state.rejoinAvailable} back={close}>
      <Text numberOfLines={1} className="text-secondary text-lg max-w-[40%]">{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</Text>
    </LibraryHeading>
    <ScrollView style={state.playback && movie ? { maxHeight: '40%' } : undefined} contentContainerStyle={actionListContent}>
      {view.error && <Text accessibilityRole="alert" className="text-ink text-lg">{t(view.error)}</Text>}
      {state.error === 'group-in-use' && <Text className="text-secondary text-lg">{t('library:groupOriginalTab')}</Text>}
      {state.rejoinAvailable && <Text className="text-ink text-lg">{t('library:groupReconnect')}</Text>}
      {!state.connected && <Text className="text-secondary text-lg">{t('library:groupDisconnected')}</Text>}
      {(state.pending || view.listing) && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {!state.group && state.connected && !state.pending && <>
        {state.rejoinAvailable && state.rejoinId && <Action label={t('library:groupRejoin')} preferred press={() => void room.join(state.rejoinId!)} />}
        {view.canCreate && <>
          <TextInput className={inputStyle} accessibilityLabel={t('library:groupName')} placeholder={t('library:groupName')}
            value={view.name} maxLength={200} onChangeText={view.setName} onSubmitEditing={() => { if (view.name.trim()) void room.create(view.name.trim()); }} />
          {!!view.name.trim() && <Action label={t('library:groupCreate')} press={() => void room.create(view.name.trim())} />}
        </>}
        {view.listFailed && <Text accessibilityRole="alert" className="text-ink text-lg">{t('library:groupListFailed')}</Text>}
        <Action label={t(view.listFailed ? 'common:retry' : 'library:groupRefresh')} disabled={view.listing} press={view.refresh} />
        {!view.listing && !view.listFailed && !view.error && !view.groups.length && <Text className="text-secondary text-lg">{t('library:groupEmpty')}</Text>}
        {view.groups.map(group => <Action key={group.groupId} label={t('library:groupJoin', { name: group.name })} description={group.participants.join(', ')} press={() => void room.join(group.groupId)} />)}
      </>}
      {state.group && <>
        <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(syncStateLabel[state.group.state])}</Text>
        <Text className="text-ink text-lg">{t('library:groupMembers')} · {state.group.participants.join(', ')}</Text>
        <Action label={t('library:groupLeave')} disabled={state.pending} press={() => void room.leave()} />
        {state.error && <Action label={t(view.playbackFailed ? 'common:retry' : 'library:groupRefreshRoom')} disabled={view.blocked} press={view.refresh} />}
        {state.awaiting && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:groupConfirmation')}</Text>}
        <Text className="text-ink text-xl">{t('player:queue')}</Text>
        <View className="flex-row flex-wrap gap-2">
          <Action disabled={view.blocked} label={t(view.repeatLabel)} press={view.cycleRepeat} />
          <Action disabled={view.blocked} label={t('library:groupShuffle')} checked={state.shuffled} toggle press={() => view.send({ type: 'shuffle', enabled: !state.shuffled })} />
          <Action disabled={view.blocked} label={t('library:groupWaitForMe')} checked={!state.ignoreWait} toggle
            description={view.playbackFailed ? t('library:groupWaitHint') : undefined}
            press={() => view.send({ type: 'ignoreWait', enabled: !state.ignoreWait })} />
        </View>
        {view.visibleEntries.map((entry, index) => <View key={entry.queueId} className="flex-row flex-wrap gap-2">
          <Action disabled={view.blocked} label={view.queueItem(entry, index, t).label} checked={entry.queueId === state.currentId}
            press={() => view.send({ type: 'select', queueId: entry.queueId })} />
          {index > 0 && <Action disabled={view.blocked} label={t('library:moveUp')} press={() => view.send({ type: 'move', queueId: entry.queueId, index: index - 1 })} />}
          {index < state.entries.length - 1 && <Action disabled={view.blocked} label={t('library:moveDown')} press={() => view.send({ type: 'move', queueId: entry.queueId, index: index + 1 })} />}
          <Action disabled={view.blocked} label={t('library:groupRemove')} press={() => view.send({ type: 'remove', queueId: entry.queueId })} />
        </View>)}
        {view.moreQueue && <Action label={t('library:groupMoreQueue')} press={view.showMoreQueue} />}
        {seed && view.offerSeed && <Action disabled={view.blocked} label={syncItemAction(seed).label} press={() => view.add(seed)} />}
        <TextInput className={inputStyle} accessibilityLabel={t('library:groupSearch')} placeholder={t('library:groupSearch')}
          value={view.term} onChangeText={view.setTerm} onSubmitEditing={() => void view.search()} />
        <Action label={t('library:search')} disabled={view.searching || !view.term.trim()} press={() => void view.search()} />
        {view.show && <Action label={t('library:groupResults')} press={view.backToResults} />}
        {view.searching && !view.searchError && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
        {view.results?.entries.map(entry => <Action key={entry.id} disabled={view.blocked || entry.kind !== 'series' && (!entry.playable || entry.missing)}
          label={syncItemAction(entry).label}
          press={() => view.selectResult(entry)} />)}
        {view.results && !view.results.entries.length && !view.searching &&
          <Text className="text-secondary text-lg">{t('library:groupNoMatches')}</Text>}
        {view.searchError ? <>
          <Text accessibilityRole="alert" className="text-ink text-lg">{t(view.searchError)}</Text>
          <Action label={t(view.searching ? 'library:loading' : 'common:retry')} disabled={view.searching} press={view.retrySearch} />
        </> : view.results?.next != null && <Action label={t('library:groupMore')} disabled={view.searching} press={view.nextResults} />}
      </>}
    </ScrollView>
    {state.playback && movie && !occupied && <GroupVideo key={state.playback.revision} hub={hub} movie={movie} group={state.playback} insets={insets} />}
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
      slotId: movie.slotId, mediaSourceId: movie.versionIdIsPlaceholder ? undefined : movie.versionId,
      ...(movie.growingRecording && { growingRecording: true }),
      directVideoProfiles: nativeDirectVideoProfiles, watchItem: movie,
    }).then(current => {
      if (!active || !group.active) { void stop(current); return; }
      stream = current;
      setNetwork({ stream: current, refreshStream: hub.refreshStream, position: group.position, group, failed: () => group.failed(), comments: libraryCommentMedia(hub, movie),
        playbackSettings: movie.playbackSettings, subtitleLabels: subtitleTrackLabels(movie, current),
        edition: current.mediaSourceId === movie.versionId ? editionFor(movie) : undefined,
        segments: current.mediaSourceId === movie.versionId ? movie.segments : undefined,
        hideChapters: !!movie.spoilerHidden,
        chapters: current.mediaSourceId === movie.versionId && !movie.spoilerHidden ? movie.chapters : undefined,
        timelinePreview: current.mediaSourceId === movie.versionId && !movie.spoilerHidden ? movie.timelinePreview : undefined,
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
    }).catch(reason => { if (active) group.failed(playbackFailure(reason)); });
    return () => { active = false; if (stream) void stop(stream); };
  }, [hub, group, movie]);
  return network && <VideoPlayer item={{ uri: network.stream.url, name: movie.title }} network={network} insets={insets}
    movie={movie}
    close={() => void group.request({ type: 'stop' }).catch(() => {})} />;
}
