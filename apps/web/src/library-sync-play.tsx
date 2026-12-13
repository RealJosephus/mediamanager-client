import { useEffect, useRef } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import type { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { syncStateLabel, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { useModal } from './modal';
import { Icon } from './transport';
import './library-sync-play.css';
import { SettingSwitch } from './selection-controls';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Props = { source: ReturnType<typeof openLibrarySource>; slot: ConnectionSlot; seed?: LibraryMovie;
  playback?: LibraryPlaybackBackend; close(): void; visible: boolean; occupied: boolean; api: SyncLibraryView; room: SyncPlayRoom };

export default function LibrarySyncPlay({ source, slot, seed, playback, close, api, room, visible, occupied }: Props) {
  const t = useMessages(), release = useRef<(() => Promise<boolean>) | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useModal(dialog, undefined, visible, 'drawer');
  const view = useSyncPlayView(room, api, visible, seed);
  const { state, movie } = view;
  useEffect(() => {
    if (occupied && state.playback) state.playback.failed();
  }, [occupied, state.playback]);
  const controls = state.group && <RoomControls room={room} view={view} seed={seed} close={close} />;
  return <dialog ref={dialog} className="room-drawer" aria-label={t('library:syncPlay')}
    onClick={event => {
      if (event.target !== dialog.current) return;
      const rect = dialog.current.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    }}
    onCancel={event => { event.preventDefault(); close(); }} onToggle={event => event.stopPropagation()}>
    <section className="server-library">
    <header className="library-heading">
      <div><h1>{state.group?.name || t('library:syncPlay')}</h1>
        <p dir="auto">{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</p></div>
      <button className="secondary" aria-label={t('common:close')} onClick={close}><Icon name="close" /></button>
    </header>
    {view.error && <p role="alert">{t(view.error)} {state.error === 'group-in-use' && t('library:groupOriginalTab')}</p>}
    {state.rejoinAvailable && <p role="status">{t('library:groupReconnect')}</p>}
    {!state.connected && <p role="status">{t('library:groupDisconnected')}</p>}
    {(state.pending || view.listing) && <p role="status">{t('library:loading')}</p>}
    {!state.group ? <fieldset disabled={!state.connected || state.pending}>
      <legend>{t('library:syncPlay')}</legend>
      {state.rejoinAvailable && state.rejoinId && <button onClick={() => void room.join(state.rejoinId!)}>{t('library:groupRejoin')}</button>}
      {view.canCreate && <form className="library-search" onSubmit={event => {
        event.preventDefault(); if (view.name.trim()) void room.create(view.name.trim());
      }}><label>{t('library:groupName')}<input value={view.name} maxLength={200} onChange={event => view.setName(event.target.value)} /></label>
        <button disabled={!view.name.trim()}>{t('library:groupCreate')}</button></form>}
      <button className="secondary" onClick={view.refresh}>{t('library:groupRefresh')}</button>
      {state.connected && !view.listing && !view.error && !view.groups.length && <p>{t('library:groupEmpty')}</p>}
      <ul>{view.groups.map(group => <li key={group.groupId}>
        <button onClick={() => void room.join(group.groupId)}>{t('library:groupJoin', { name: group.name })}</button>
        <span dir="auto"> {group.participants.join(', ')}</span>
      </li>)}</ul>
    </fieldset> : state.playback && movie && !occupied
      ? <LibraryMoviePlayer key={state.playback.revision} movie={movie} source={source} release={release}
        disabled={false} playback={playback} group={state.playback} groupControls={controls} onStopped={() => {}} />
      : controls}
    </section>
  </dialog>;
}

function RoomControls({ room, view, seed, close }: { room: SyncPlayRoom; view: ReturnType<typeof useSyncPlayView>; seed?: LibraryMovie; close(): void }) {
  const t = useMessages(), { state } = view;
  if (!state.group) return null;
  return <>
      <div className="room-roster">
        <p role="status">{t(syncStateLabel[state.group.state])}</p>
        <p>{t('library:groupMembers')} · <span dir="auto">{state.group.participants.join(', ')}</span></p>
        <button className="secondary" disabled={state.pending} onClick={() => void room.leave()}>{t('library:groupLeave')}</button>
        {state.error && <button className="secondary" disabled={state.pending} onClick={view.refresh}>{t('library:groupRefreshRoom')}</button>}
        <button className="secondary room-minimize" onClick={close}>{t('common:close')}</button>
      </div>
      {state.awaiting && <p role="status">{t('library:groupConfirmation')}</p>}
      <fieldset disabled={view.blocked} className="room-queue">
      <legend>{t('player:queue')}</legend>
      <div className="library-detail-actions">
        <button className="secondary" onClick={view.cycleRepeat}>{t(view.repeatLabel)}</button>
        <SettingSwitch label={t('library:groupShuffle')} checked={state.shuffled} onChange={enabled => view.send({ type: 'shuffle', enabled })} />
        <SettingSwitch label={t('library:groupWaitForMe')} checked={!state.ignoreWait} onChange={wait => view.send({ type: 'ignoreWait', enabled: !wait })} />
      </div>
      <ol>{view.visibleEntries.map((entry, index) => <li key={entry.queueId}>
        <button className="room-occurrence" aria-current={state.currentId === entry.queueId || undefined} onClick={() => view.send({ type: 'select', queueId: entry.queueId })}>
          {view.title(entry) ?? t('library:groupQueueItem', { number: index + 1 })}</button>
        {index > 0 && <button className="secondary" onClick={() => view.send({ type: 'move', queueId: entry.queueId, index: index - 1 })}>{t('library:moveUp')}</button>}
        {index < state.entries.length - 1 && <button className="secondary" onClick={() => view.send({ type: 'move', queueId: entry.queueId, index: index + 1 })}>{t('library:moveDown')}</button>}
        <button className="secondary" onClick={() => view.send({ type: 'remove', queueId: entry.queueId })}>{t('library:groupRemove')}</button>
      </li>)}</ol>
      {view.moreQueue && <button className="secondary" onClick={view.showMoreQueue}>{t('library:groupMoreQueue')}</button>}
      {seed && <button onClick={() => view.add(seed)}>{t('library:groupAdd', { name: seed.title })}</button>}
      <form className="library-search" onSubmit={event => { event.preventDefault(); void view.search(); }}>
        <label>{t('library:groupSearch')}<input type="search" value={view.term} onChange={event => view.setTerm(event.target.value)} /></label>
        <button className="secondary" disabled={view.searching || !view.term.trim()}>{t('library:search')}</button>
      </form>
      {view.show && <button className="secondary" onClick={view.backToResults}><Icon name="back" />{t('library:groupResults')}</button>}
      {view.searching && <p role="status">{t('library:loading')}</p>}
      {view.results && <ul>{view.results.entries.map(entry => <li key={entry.id}>
        <button onClick={() => view.selectResult(entry)}>{entry.kind === 'series' ? t('library:groupEpisodes', { name: entry.title })
          : t('library:groupAdd', { name: [entry.seriesName ?? view.show?.title, entry.title].filter(Boolean).join(' · ') })}</button>
      </li>)}</ul>}
      {view.results && !view.results.entries.length && !view.searching && <p role="status">{t('library:groupNoMatches')}</p>}
      {view.results?.next != null && <button className="secondary" disabled={view.searching} onClick={view.nextResults}>{t('library:groupMore')}</button>}
      </fieldset>
  </>;
}
