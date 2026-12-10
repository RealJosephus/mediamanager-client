import { useMemo, useRef } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import type { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { syncStateLabel, useRoomHandle, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { SettingSwitch } from './selection-controls';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Props = { source: ReturnType<typeof openLibrarySource>; slot: ConnectionSlot; seed?: LibraryMovie;
  playback?: LibraryPlaybackBackend; close(): void };

export default function LibrarySyncPlay(props: Props) {
  const { source, slot } = props;
  const api = useMemo<SyncLibraryView>(() => ({
    open: source.openGroup,
    details: (id, slotId) => source.call('details', id, undefined, slotId),
    search: (term, offset, slotId) => source.call('browse', term, offset, false, slotId),
  }), [source]);
  const room = useRoomHandle(api, slot.slotId);
  return room && <GroupView {...props} api={api} room={room} />;
}

function GroupView({ source, slot, seed, playback, close, api, room }: Props & { api: SyncLibraryView; room: SyncPlayRoom }) {
  const t = useMessages(), release = useRef<(() => Promise<boolean>) | null>(null);
  const view = useSyncPlayView(room, api, seed);
  const { state, movie } = view;
  const controls = state.group && <RoomControls room={room} view={view} seed={seed?.slotId === slot.slotId ? seed : undefined} />;
  return <section className="server-library">
    <header className="library-heading">
      <div><h1>{state.group?.name || t('library:syncPlay')}</h1>
        <p dir="auto">{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</p></div>
      <button className="secondary" onClick={close}>{t('common:close')}</button>
    </header>
    {view.error && <p role="alert">{t(view.error)}</p>}
    {state.rejoinId && <p role="status">{t('library:groupReconnect')}</p>}
    {!state.connected && <p role="status">{t('library:groupDisconnected')}</p>}
    {state.pending && <p role="status">{t('library:loading')}</p>}
    {!state.group ? <fieldset disabled={!state.connected || state.pending}>
      <legend>{t('library:syncPlay')}</legend>
      {state.rejoinId && <button onClick={() => void room.join(state.rejoinId!)}>{t('library:groupRejoin')}</button>}
      {view.canCreate && <form className="library-search" onSubmit={event => {
        event.preventDefault(); if (view.name.trim()) void room.create(view.name.trim());
      }}><label>{t('library:groupName')}<input value={view.name} maxLength={200} onChange={event => view.setName(event.target.value)} /></label>
        <button disabled={!view.name.trim()}>{t('library:groupCreate')}</button></form>}
      <button className="secondary" onClick={view.refresh}>{t('library:groupRefresh')}</button>
      {state.connected && !view.groups.length && <p>{t('library:groupEmpty')}</p>}
      <ul>{view.groups.map(group => <li key={group.groupId}>
        <button onClick={() => void room.join(group.groupId)}>{t('library:groupJoin', { name: group.name })}</button>
        <span dir="auto"> {group.participants.join(', ')}</span>
      </li>)}</ul>
    </fieldset> : state.playback && movie
      ? <LibraryMoviePlayer key={state.playback.revision} movie={movie} source={source} release={release}
        disabled={false} playback={playback} group={state.playback} groupControls={controls} onStopped={() => {}} />
      : controls}
  </section>;
}

function RoomControls({ room, view, seed }: { room: SyncPlayRoom; view: ReturnType<typeof useSyncPlayView>; seed?: LibraryMovie }) {
  const t = useMessages(), { state } = view;
  if (!state.group) return null;
  return <>
      <p role="status">{t(syncStateLabel[state.group.state])}</p>
      <p>{t('library:groupMembers')} · <span dir="auto">{state.group.participants.join(', ')}</span></p>
      <button className="secondary" disabled={state.pending} onClick={() => void room.leave()}>{t('library:groupLeave')}</button>
      <h2>{t('player:queue')}</h2>
      {state.entries.length > 0 && <div className="library-detail-actions">
        <button className="secondary" onClick={view.cycleRepeat}>{t(view.repeatLabel)}</button>
        <SettingSwitch label={t('library:groupShuffle')} checked={state.shuffled} onChange={enabled => view.send({ type: 'shuffle', enabled })} />
        <SettingSwitch label={t('library:groupWaitForMe')} checked={!state.ignoreWait} onChange={wait => view.send({ type: 'ignoreWait', enabled: !wait })} />
      </div>}
      <ol>{view.visibleEntries.map((entry, index) => <li key={entry.queueId}>
        <button aria-current={state.currentId === entry.queueId || undefined} onClick={() => view.send({ type: 'select', queueId: entry.queueId })}>
          {view.title(entry) ?? t('library:groupQueueItem', { number: index + 1 })}</button>
        {index > 0 && <button className="secondary" onClick={() => view.send({ type: 'move', queueId: entry.queueId, index: index - 1 })}>{t('library:moveUp')}</button>}
        {index < state.entries.length - 1 && <button className="secondary" onClick={() => view.send({ type: 'move', queueId: entry.queueId, index: index + 1 })}>{t('library:moveDown')}</button>}
        <button className="secondary" onClick={() => view.send({ type: 'remove', queueId: entry.queueId })}>{t('library:groupRemove')}</button>
      </li>)}</ol>
      {view.moreQueue && <button className="secondary" onClick={view.showMoreQueue}>{t('library:loadMore')}</button>}
      {seed && <button onClick={() => view.add(seed)}>{t('library:groupAdd', { name: seed.title })}</button>}
      <form className="library-search" onSubmit={event => { event.preventDefault(); void view.search(); }}>
        <label>{t('library:searchMovies')}<input type="search" value={view.term} onChange={event => view.setTerm(event.target.value)} /></label>
        <button className="secondary">{t('library:search')}</button>
      </form>
      {view.results && <ul>{view.results.entries.map(entry => <li key={entry.id}>
        <button onClick={() => view.add(entry)}>{t('library:groupAdd', { name: entry.title })}</button>
      </li>)}</ul>}
      {view.results?.next != null && <button className="secondary" onClick={() => void view.search(view.results!.next!)}>{t('library:loadMore')}</button>}
  </>;
}
