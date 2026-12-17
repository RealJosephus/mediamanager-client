import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SyncAction } from '@mediamanager/plugin-sdk';
import { useMessages } from '@mediamanager/i18n/react';
import { cardIcon } from '@mediamanager/app-state/home';
import type { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { syncStateLabel, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { fitDialog, useModal } from './modal';
import { EmptyState } from './empty-state';
import { Icon } from './icon';
import { ListCreationForm } from './media-list';
import { ListItemTools, scrollMediaList, useListReorder } from './list-reorder';
import { IconButton, LibraryHeading } from './library-heading';
import './library-sync-play.css';
import { SettingSwitch } from './selection-controls';
import { LibrarySearchFields, useSearchResultFocus } from './library-search';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Props = { source: ReturnType<typeof openLibrarySource>; slot: ConnectionSlot; seed?: LibraryMovie;
  playback?: LibraryPlaybackBackend; close(): void; visible: boolean; occupied: boolean; api: SyncLibraryView; room: SyncPlayRoom };

export default function LibrarySyncPlay({ source, slot, seed, playback, close, api, room, visible, occupied }: Props) {
  const t = useMessages(), release = useRef<(() => Promise<boolean>) | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useModal(dialog, undefined, visible, 'drawer');
  useLayoutEffect(() => { if (visible) return fitDialog(dialog.current!); }, [visible]);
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
    <LibraryHeading dialog title={state.group?.name || t('library:syncPlay')} subtitle={[slot.serverName, slot.username].filter(Boolean).join(' · ')}
      action={{ icon: 'close', run: close }}>
      {!state.group && <IconButton icon="reload" label={t('library:groupRefresh')} onClick={view.refresh}
        disabled={!state.connected || state.pending || view.listing} />}
    </LibraryHeading>
    {view.error && <p role="alert">{t(view.error)} {state.error === 'group-in-use' && t('library:groupOriginalTab')}</p>}
    {state.rejoinAvailable && <p role="status">{t('library:groupReconnect')}</p>}
    {!state.connected && <p role="status">{t('library:groupDisconnected')}</p>}
    {(state.pending || view.listing) && <p role="status">{t('library:loading')}</p>}
    {!state.group ? <fieldset className="media-list room-lobby" aria-label={t('library:syncPlay')} disabled={!state.connected || state.pending}>
      {state.rejoinAvailable && state.rejoinId && <button className="secondary" onClick={() => void room.join(state.rejoinId!)}>{t('library:groupRejoin')}</button>}
      {view.canCreate && <ListCreationForm label={t('library:groupName')} action={t('library:groupCreate')}
        name={view.name} rename={view.setName} maxLength={200} create={() => void room.create(view.name.trim())} />}
      {state.connected && !view.listing && !view.error && !view.groups.length && <EmptyState icon="people" title={t('library:groupEmpty')} />}
      {!!view.groups.length && <ul>{view.groups.map(group => <li key={group.groupId}>
        <button className="member" aria-label={t('library:groupJoin', { name: group.name })} aria-description={group.participants.join(', ')}
          onClick={() => void room.join(group.groupId)}>
          <Icon name="people" size={18} />
          <span><bdi>{t('library:groupJoin', { name: group.name })}</bdi><small dir="auto">{group.participants.join(', ')}</small></span>
        </button>
      </li>)}</ul>}
    </fieldset> : state.playback && movie && !occupied
      ? <LibraryMoviePlayer key={state.playback.revision} movie={movie} source={source} release={release}
        disabled={false} playback={playback} group={state.playback} groupControls={controls} onStopped={() => {}} />
      : controls}
    </section>
  </dialog>;
}

function RoomControls({ room, view, seed, close }: { room: SyncPlayRoom; view: ReturnType<typeof useSyncPlayView>; seed?: LibraryMovie; close(): void }) {
  const t = useMessages(), { state } = view;
  const field = useRef<HTMLInputElement>(null), results = useRef<HTMLUListElement>(null);
  const focusResult = useSearchResultFocus(field, results, view.searching);
  const reorder = useListReorder(view.blocked, scrollMediaList);
  const returnIndex = useRef<number>(undefined), back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (returnIndex.current === undefined) return;
    if (view.show) back.current?.focus();
    else {
      results.current?.querySelectorAll('button')[returnIndex.current]?.focus();
      returnIndex.current = undefined;
    }
  }, [view.show]);
  function send(action: SyncAction, index?: number) {
    reorder.rememberFocus(index, action.type === 'remove' ? () => field.current : undefined);
    view.send(action);
  }
  if (!state.group) return null;
  return <>
      <div className="room-roster">
        <div><p role="status">{t(syncStateLabel[state.group.state])}</p>
          <p>{t('library:groupMembers')} · <bdi>{state.group.participants.join(', ')}</bdi></p></div>
        <button className="secondary" disabled={state.pending} onClick={() => void room.leave()}>{t('library:groupLeave')}</button>
        {state.error && <button className="secondary" disabled={state.pending} onClick={view.refresh}>{t('library:groupRefreshRoom')}</button>}
        <IconButton className="room-minimize" icon="close" label={t('common:close')} onClick={close} />
      </div>
      {state.awaiting && <p role="status">{t('library:groupConfirmation')}</p>}
      <fieldset disabled={view.blocked} className="room-queue media-list" aria-label={t('player:queue')}>
      <div className="library-nav">
        <h3>{t('player:queue')}</h3>
        <button className="secondary" onClick={() => { reorder.rememberFocus(); view.cycleRepeat(); }}>{t(view.repeatLabel)}</button>
      </div>
      <div className="library-detail-actions">
        <SettingSwitch label={t('library:groupShuffle')} checked={state.shuffled}
          onChange={enabled => send({ type: 'shuffle', enabled })} />
        <SettingSwitch label={t('library:groupWaitForMe')} checked={!state.ignoreWait}
          onChange={wait => send({ type: 'ignoreWait', enabled: !wait })} />
      </div>
      {!!view.visibleEntries.length && <ol className="list-rows">{view.visibleEntries.map((entry, index) => {
        const { title, label } = view.queueItem(entry, index, t);
        const move = (to: number) => send({ type: 'move', queueId: entry.queueId, index: to }, index);
        return <li key={entry.queueId} {...reorder.row(index)}>
          <button className="member room-occurrence" aria-current={state.currentId === entry.queueId || undefined}
            aria-label={label} onClick={() => send({ type: 'select', queueId: entry.queueId }, index)}>
            {title && <span className="list-number">{index + 1}</span>}
            <bdi>{title || label}</bdi>
          </button>
          <ListItemTools title={label} move={{
            up: index ? () => move(index - 1) : undefined,
            down: index < state.entries.length - 1 ? () => move(index + 1) : undefined,
          }} remove={{ label: t('library:groupRemove'), run: () => send({ type: 'remove', queueId: entry.queueId }, index) }}>
            {reorder.handle(index, move, t('catalog:moveItem'))}
          </ListItemTools>
        </li>;
      })}</ol>}
      {view.moreQueue && <button className="secondary" onClick={view.showMoreQueue}>{t('library:groupMoreQueue')}</button>}
      {seed && <button className="secondary" onClick={() => view.add(seed)}>{t('library:groupAdd', { name: seed.title })}</button>}
      <form className="library-search" onSubmit={event => { event.preventDefault(); focusResult(false); void view.search(); }}>
        <LibrarySearchFields ref={field} label={t('library:groupSearch')} value={view.term} onChange={view.setTerm}
          submitDisabled={view.searching || !view.term.trim()} />
      </form>
      {view.show && <LibraryHeading dialog title={view.show.title} action={{ ref: back, label: t('library:groupResults'), run: view.backToResults }} />}
      {view.searching && <p role="status">{t('library:loading')}</p>}
      {view.results && <ul ref={results}>{view.results.entries.map((entry, index) => {
        const series = entry.kind === 'series', parent = entry.seriesName ?? view.show?.title;
        const label = series ? t('library:groupEpisodes', { name: entry.title })
          : t('library:groupAdd', { name: [parent, entry.title].filter(Boolean).join(' · ') });
        return <li key={entry.id}>
          <button className="member" aria-label={label} title={label} disabled={!series && (!entry.playable || entry.missing)}
            onClick={() => {
              if (series) returnIndex.current = index;
              view.selectResult(entry);
            }}>
            <Icon name={cardIcon[entry.kind]} size={18} />
            <span><bdi>{entry.title}</bdi>{parent && parent !== view.show?.title && <small dir="auto">{parent}</small>}</span>
            <Icon name={series ? 'chevron-right' : 'plus'} size={18} />
          </button>
        </li>;
      })}</ul>}
      {view.results && !view.results.entries.length && !view.searching && <EmptyState icon="search" title={t('library:groupNoMatches')} />}
      {view.results?.next != null && <button className="secondary" disabled={view.searching} onClick={view.nextResults}>{t('library:groupMore')}</button>}
      </fieldset>
  </>;
}
