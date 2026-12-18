import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SyncAction } from '@mediamanager/plugin-sdk';
import { useMessages } from '@mediamanager/i18n/react';
import { cardIcon } from '@mediamanager/app-state/home';
import type { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { syncItemAction, syncStateLabel, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { fitDialog, useModal } from './modal';
import { EmptyState, InlineError, RetryNotice } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { observePanelSize } from './anchored-panel';
import { ListCreationForm, ListOption } from './media-list';
import { ListItemTools, useListReorder } from './list-reorder';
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
  // Keep the inline form and its selection mounted across remote queue changes.
  const [panel, setPanel] = useState(false);
  const active = state.playback && movie && !occupied;
  const inline = !active || !panel;
  const feedback = useId();
  const inForm = view.createFailed && view.canCreate;
  const focused = useRef<HTMLElement>(null), dismiss = useRef<HTMLButtonElement>(null);
  const groupId = state.group?.groupId;
  useLayoutEffect(() => {
    if (dialog.current) dialog.current.scrollTop = 0;
  }, [groupId]);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node?.open || view.blocked || !visible) return;
    if (inForm) node.querySelector('.list-creation')?.scrollIntoView({ block: 'nearest' });
    // A disabled fieldset releases focus until the server confirms the operation.
    const target = focused.current;
    if (document.activeElement === document.body || document.activeElement === node) {
      const current = target?.matches('.room-refresh') && node.querySelector<HTMLElement>('.room-occurrence[aria-current]');
      const retry = view.listFailed && node.querySelector<HTMLElement>('.room-lobby .mm-empty-state button');
      const restored = (target?.closest('.mm-empty-state') || target?.matches('.member')) &&
        node.querySelector<HTMLElement>('.room-list-refresh');
      const fallback = retry || current || restored;
      if (target?.isConnected && !target.matches(':disabled')) target.focus({ preventScroll: true });
      else if (fallback) focusAndReveal(fallback);
      else dismiss.current?.focus({ preventScroll: true });
    }
    if (target?.matches('.room-lobby .member:focus')) target.scrollIntoView({ block: 'nearest' });
  }, [view.blocked, groupId, inForm, visible, view.listFailed, view.listing]);
  useLayoutEffect(() => {
    const target = document.activeElement;
    if (!visible || !inline || !target?.closest('.room-queue')) return;
    (target.closest('form') ?? target).scrollIntoView({ block: 'nearest' });
  }, [visible, inline, active, state.playback?.revision]);
  useEffect(() => {
    if (occupied && state.playback) state.playback.failed();
  }, [occupied, state.playback]);
  const waiting = state.pending || view.listing && !view.error && !view.listFailed ? t('library:loading')
    : state.awaiting ? t('library:groupConfirmation') : undefined;
  const message = waiting ?? (view.error && t(view.error) + (state.error === 'group-in-use' ? ' ' + t('library:groupOriginalTab') : ''));
  const notice = !inForm && message && <RoomNotice id={feedback} message={message} error={!waiting} />;
  const refresh = state.group && view.error && <IconButton className="room-refresh" icon="reload" label={t('library:groupRefreshRoom')}
    aria-describedby={feedback} aria-busy={state.pending} aria-disabled={state.pending} onClick={view.refresh} />;
  const heading = <LibraryHeading dialog title={state.group?.name || t('library:syncPlay')}
    subtitle={notice || [slot.serverName, slot.username].filter(Boolean).join(' · ')}
    action={{ icon: 'close', run: close, ref: dismiss }}>
    {state.group ? refresh : !view.listFailed && <IconButton className="room-list-refresh" icon="reload" label={t('library:groupRefresh')} onClick={view.refresh}
      disabled={!state.connected || state.pending} aria-disabled={view.listing} aria-busy={view.listing} />}
  </LibraryHeading>;
  const controls = state.group && <RoomControls room={room} view={view} seed={seed} close={close} feedback={notice ? feedback : undefined} />;
  return <dialog ref={dialog} className="room-drawer" aria-label={t('library:syncPlay')}
    onFocusCapture={event => {
      if (event.target instanceof HTMLElement && event.target !== dialog.current) focused.current = event.target;
    }}
    onClick={event => {
      if (event.target !== dialog.current) return;
      const rect = dialog.current.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    }}
    onCancel={event => {
      event.preventDefault();
      if (view.show && dialog.current?.querySelector('.room-queue:focus-within')) view.backToResults();
      else close();
    }} onToggle={event => event.stopPropagation()}>
    <section className="server-library">
    {inline && heading}
    {state.rejoinAvailable && <p role="status">{t('library:groupReconnect')}</p>}
    {!state.connected && <p role="status">{t('library:groupDisconnected')}</p>}
    {!state.group ? <fieldset className="media-list room-lobby" aria-label={t('library:syncPlay')}
      aria-describedby={notice ? feedback : undefined}
      disabled={!state.connected || state.pending} aria-busy={state.pending || view.listing}>
      {view.listFailed && <RetryNotice message={t('library:groupListFailed')} emptyIcon="people" pending={view.listing} retry={view.refresh} />}
      {state.rejoinAvailable && state.rejoinId && <button className="secondary" onClick={() => void room.join(state.rejoinId!)}>{t('library:groupRejoin')}</button>}
      {view.canCreate && <ListCreationForm label={t('library:groupName')} action={t('library:groupCreate')}
        name={view.name} rename={view.setName} maxLength={200} create={() => void room.create(view.name.trim())}
        error={inForm && view.error ? t(view.error) : undefined} />}
      {state.connected && !state.pending && !view.listing && !view.listFailed && !view.error && !view.groups.length && <EmptyState icon="people" title={t('library:groupEmpty')} />}
      {!!view.groups.length && <ul>{view.groups.map(group => <li key={group.groupId}>
        <ListOption icon="people" label={t('library:groupJoin', { name: group.name })} detail={group.participants.join(', ')}
          onClick={() => void room.join(group.groupId)} />
      </li>)}</ul>}
    </fieldset> : active && state.playback && movie &&
      <LibraryMoviePlayer key={state.playback.revision} movie={movie} source={source} release={release}
        disabled={false} playback={playback} group={state.playback} onStopped={() => {}}
        groupControls={{ setPanel, body: panel && controls, notice: notice && <div className="room-panel-notice">{notice}{refresh}</div> }} />}
    {inline && controls}
    </section>
  </dialog>;
}

function RoomNotice({ id, message, error }: { id: string; message: string; error: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const header = ref.current?.closest<HTMLElement>('.library-page-head');
    const scroller = header?.closest<HTMLElement>('.room-drawer');
    if (!header || !scroller) return;
    const measure = () => scroller.style.setProperty('--room-notice-height', header.offsetHeight + 'px');
    measure();
    const stop = observePanelSize(measure, header);
    return () => { stop(); scroller.style.removeProperty('--room-notice-height'); };
  }, [message]);
  return <div ref={ref} className="room-notice">
    {error ? <InlineError id={id}>{message}</InlineError> : <span id={id} role="status">{message}</span>}
  </div>;
}

function RoomControls({ room, view, seed, close, feedback }: {
  room: SyncPlayRoom; view: ReturnType<typeof useSyncPlayView>; seed?: LibraryMovie; close(): void; feedback?: string;
}) {
  const t = useMessages(), { state } = view;
  const field = useRef<HTMLInputElement>(null), results = useRef<HTMLUListElement>(null);
  const focusResult = useSearchResultFocus(field, results, view.searching);
  const notice = useRef<HTMLDivElement>(null), describedBy = useId();
  const nextFocus = useRef<number>(undefined);
  const reorder = useListReorder(view.blocked);
  const returnIndex = useRef<number>(undefined), back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (returnIndex.current === undefined) return;
    const target = view.show ? back.current : results.current?.querySelectorAll('button')[returnIndex.current];
    if (target) focusAndReveal(target);
    if (!view.show) returnIndex.current = undefined;
  }, [view.show]);
  function readMore(read: () => void) {
    nextFocus.current = view.results?.entries.length ?? 0;
    read();
  }
  useLayoutEffect(() => {
    if (view.searching) return;
    const index = nextFocus.current;
    nextFocus.current = undefined;
    const active = document.activeElement;
    const form = field.current?.form;
    const released = active === document.body;
    const box = notice.current;
    if (box) {
      if (!released && active !== back.current && !form?.contains(active) && !box.contains(active)) return;
      if (released) (box.querySelector('button') ?? field.current)?.focus({ preventScroll: true });
      box.scrollIntoView({ block: 'nearest' });
    } else if (index != null && released) {
      const buttons = results.current?.querySelectorAll('button') ?? [];
      const target = Array.from(buttons).slice(index).find(node => !node.matches(':disabled')) ?? field.current;
      if (target) focusAndReveal(target);
    } else if (view.results && form?.contains(active)) form.scrollIntoView({ block: 'nearest' });
  }, [view.searching, view.searchError, view.results]);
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
        <IconButton className="room-minimize" icon="close" label={t('common:close')} onClick={close} />
      </div>
      <fieldset disabled={view.blocked} className="room-queue media-list" aria-label={t('player:queue')}
        aria-busy={view.blocked} aria-describedby={feedback}>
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
          <ListItemTools title={label} move={reorder.moves(index, state.entries.length, move)}
            remove={{ label: t('library:groupRemove'), run: () => send({ type: 'remove', queueId: entry.queueId }, index) }}>
            {reorder.handle(index, move, t('catalog:moveItem'))}
          </ListItemTools>
        </li>;
      })}</ol>}
      {view.moreQueue && <button className="secondary" onClick={view.showMoreQueue}>{t('library:groupMoreQueue')}</button>}
      {seed && view.offerSeed && <button className="secondary" onClick={() => {
        reorder.rememberFocus();
        view.add(seed);
      }}>{syncItemAction(seed).label}</button>}
      <form className="library-search" role="search" onSubmit={event => {
        event.preventDefault();
        focusResult(false);
        if (document.activeElement !== field.current) nextFocus.current = 0;
        void view.search();
      }}>
        <LibrarySearchFields ref={field} label={t('library:groupSearch')} value={view.term} onChange={view.setTerm}
          aria-describedby={view.searchError ? describedBy : undefined}
          submitDisabled={view.searching || !view.term.trim()} />
      </form>
      {view.show && <LibraryHeading dialog title={view.show.title} action={{ ref: back, label: t('library:groupResults'), run: view.backToResults }} />}
      {view.searching && !view.searchError && <p role="status">{t('library:loading')}</p>}
      {view.results && <ul ref={results}>{view.results.entries.map((entry, index) => {
        const series = entry.kind === 'series', { label, title, detail } = syncItemAction(entry, !!view.show);
        return <li key={entry.id}>
          <ListOption icon={cardIcon[entry.kind]} action={series ? 'chevron-right' : 'plus'} label={title} detail={detail}
            aria-label={label} title={label} disabled={!series && (!entry.playable || entry.missing)}
            onClick={() => {
              if (series) returnIndex.current = index;
              else reorder.rememberFocus();
              view.selectResult(entry);
            }} />
        </li>;
      })}</ul>}
      {view.searchError ? <div ref={notice} id={describedBy}>
        <RetryNotice message={t(view.searchError)} pending={view.searching} retry={() => readMore(view.retrySearch)} />
      </div> : <>
        {view.results && !view.results.entries.length && !view.searching && <div ref={notice}>
          <EmptyState icon="search" title={t('library:groupNoMatches')} />
        </div>}
        {view.results?.next != null && <button className="secondary" disabled={view.searching}
          onClick={() => readMore(view.nextResults)}>{t('library:groupMore')}</button>}
      </>}
      </fieldset>
  </>;
}
