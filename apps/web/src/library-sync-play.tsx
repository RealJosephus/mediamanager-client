import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SyncAction } from '@mediamanager/plugin-sdk';
import { useMessages } from '@mediamanager/i18n/react';
import { cardIcon } from '@mediamanager/app-state/home';
import type { SyncPlayRoom } from '@mediamanager/app-state/sync-play';
import { syncItemAction, syncStateLabel, useSyncPlayView, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { fitDialog, useModal } from './modal';
import { EmptyState, InlineError, PageFooter, RetryNotice } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { ListCreationForm, ListOption } from './media-list';
import { ListItemTools, useListReorder } from './list-reorder';
import { IconButton, LibraryHeading } from './library-heading';
import './library-sync-play.css';
import { moveMenuFocus, SettingSwitch } from './selection-controls';
import { EmptySearch, LibrarySearchFields, restoreBrowsePosition, usePageAction, useSearchResultFocus } from './library-search';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Props = { source: ReturnType<typeof openLibrarySource>; slot: ConnectionSlot; seed?: LibraryMovie;
  playback?: LibraryPlaybackBackend; close(): void; visible: boolean; occupied: boolean; api: SyncLibraryView; room: SyncPlayRoom };

export default function LibrarySyncPlay({ source, slot, seed, playback, close, api, room, visible, occupied }: Props) {
  const t = useMessages(), release = useRef<(() => Promise<boolean>) | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useModal(dialog, undefined, visible, 'drawer');
  const view = useSyncPlayView(room, api, visible, seed);
  const { state, movie } = view;
  // Keep the inline form and its selection mounted across remote queue changes.
  const [panel, setPanel] = useState(false);
  const active = state.playback && movie && !occupied;
  const inline = !active || !panel;
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (visible) return fitDialog(dialog.current!, undefined, header.current); }, [visible, inline]);
  const feedback = useId();
  const inForm = view.createFailed && view.canCreate;
  const focused = useRef<HTMLElement>(null), dismiss = useRef<HTMLButtonElement>(null);
  const starting = useRef<string>(undefined);
  const groupId = state.group?.groupId;
  useLayoutEffect(() => {
    if (dialog.current) dialog.current.scrollTop = 0;
  }, [groupId]);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!visible || !groupId || !inline) starting.current = undefined;
    if (!node?.open || view.blocked || !visible) return;
    if (state.error) starting.current = undefined;
    // Reveal the player only on the client that started or retried playback. A remote
    // start must leave another member's search, selection and scroll position alone.
    if (starting.current && !state.playback && state.currentId) return;
    if (starting.current && state.playback?.entry.itemId === starting.current) {
      if (!active) return;
      node.scrollTop = 0;
      node.querySelector<HTMLElement>('.stage')?.focus({ preventScroll: true });
    }
    if (state.playback) starting.current = undefined;
    if (inForm) node.querySelector('.list-creation')?.scrollIntoView({ block: 'nearest' });
    // A disabled fieldset releases focus until the server confirms the operation.
    const target = focused.current;
    if (document.activeElement === document.body || document.activeElement === node) {
      const current = target?.matches('.room-refresh') && node.querySelector<HTMLElement>('.room-occurrence[aria-current]');
      const retry = node.querySelector<HTMLElement>('.room-recovery .mm-load-button, .room-lobby .mm-empty-state[role=alert] button');
      const restored = (target?.closest('.mm-empty-state') || target?.matches('.member')) &&
        node.querySelector<HTMLElement>('.room-list-refresh');
      const fallback = retry || current || restored;
      if (target?.isConnected && !target.matches(':disabled')) target.focus({ preventScroll: true });
      else if (fallback) focusAndReveal(fallback);
      else dismiss.current?.focus({ preventScroll: true });
    }
    if (target?.matches('.room-lobby .member:focus')) target.scrollIntoView({ block: 'nearest' });
  }, [view.blocked, groupId, inForm, visible, view.listFailed, view.listing, inline, state.error, state.playback, active]);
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
  const notice = !inForm && !view.playbackFailed && message && <div className="room-notice">
    {waiting ? <span id={feedback} role="status">{message}</span> : <InlineError id={feedback}>{message}</InlineError>}
  </div>;
  const refresh = state.group && view.error && !view.playbackFailed && <IconButton className="room-refresh" icon="reload" label={t('library:groupRefreshRoom')}
    aria-describedby={feedback} aria-busy={state.pending} aria-disabled={state.pending} onClick={view.refresh} />;
  const heading = <LibraryHeading ref={header} dialog title={state.group?.name || t('library:syncPlay')}
    subtitle={notice || [slot.serverName, slot.username].filter(Boolean).join(' · ')}
    action={{ icon: 'close', run: close, ref: dismiss }}>
    {state.group ? refresh : !view.listFailed && <IconButton className="room-list-refresh" icon="reload" label={t('library:groupRefresh')} onClick={view.refresh}
      disabled={!state.connected || state.pending} aria-disabled={view.listing} aria-busy={view.listing} />}
  </LibraryHeading>;
  const controls = state.group && <RoomControls room={room} view={view} seed={seed} close={close}
    starting={id => { starting.current = id; }} feedback={notice ? feedback : undefined} />;
  return <dialog ref={dialog} className="room-drawer" aria-label={t('library:syncPlay')}
    onFocusCapture={event => {
      if (event.target instanceof HTMLElement && event.target !== dialog.current) {
        if (event.target !== focused.current) starting.current = undefined;
        focused.current = event.target;
      }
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
      {!!view.groups.length && <ul onKeyDown={moveMenuFocus}>{view.groups.map(group => <li key={group.groupId}>
        <ListOption icon="people" label={t('library:groupJoin', { name: group.name })} detail={group.participants.join(', ')}
          onClick={() => void room.join(group.groupId)} />
      </li>)}</ul>}
    </fieldset> : active && state.playback && movie &&
      <LibraryMoviePlayer key={state.playback.revision} movie={movie} source={source} release={release}
        disabled={false} playback={playback} group={state.playback} onStopped={() => {}}
        groupControls={{ setPanel, name: state.group.name, body: panel && controls,
          notice: notice && <div className="room-panel-notice">{notice}{refresh}</div> }} />}
    {inline && controls}
    </section>
  </dialog>;
}

function RoomControls({ room, view, seed, close, starting, feedback }: {
  room: SyncPlayRoom; view: ReturnType<typeof useSyncPlayView>; seed?: LibraryMovie; close(): void; starting(id: string): void; feedback?: string;
}) {
  const t = useMessages(), { state } = view;
  const field = useRef<HTMLInputElement>(null), results = useRef<HTMLUListElement>(null);
  const focusResult = useSearchResultFocus(field, results, view.searching);
  const notice = useRef<HTMLDivElement>(null), describedBy = useId();
  const submitted = useRef(false);
  const { action, request } = usePageAction(results, view.searching, '.member:enabled', field, view.show);
  const reorder = useListReorder(view.blocked);
  const origin = useRef<{ index: number; scrollTop?: number }>(undefined), back = useRef<HTMLButtonElement>(null);
  const resultsPane = () => results.current?.closest<HTMLElement>('[data-group=room], .room-drawer');
  useLayoutEffect(() => {
    if (!origin.current) return;
    if (view.show) {
      if (back.current) focusAndReveal(back.current);
      return;
    }
    const pane = resultsPane();
    if (pane) restoreBrowsePosition(pane, '.room-queue ul .member', origin.current);
    origin.current = undefined;
  }, [view.show]);
  useLayoutEffect(() => {
    if (view.searching) return;
    const fromButton = submitted.current;
    submitted.current = false;
    const active = document.activeElement;
    const form = field.current?.form;
    const released = active === document.body;
    const box = notice.current;
    if (box) {
      if (!released && active !== back.current && !form?.contains(active) && !box.contains(active)) return;
      if (released) (box.querySelector('button') ?? field.current)?.focus({ preventScroll: true });
      box.scrollIntoView({ block: 'nearest' });
    } else if (fromButton && released) {
      const target = results.current?.querySelector<HTMLButtonElement>('.member:enabled') ?? field.current;
      if (target) focusAndReveal(target);
    } else if (view.results && form?.contains(active)) form.scrollIntoView({ block: 'nearest' });
  }, [view.searching, view.searchError, view.results]);
  function send(action: SyncAction, index?: number) {
    reorder.rememberFocus(index, action.type === 'remove' ? () => field.current : undefined);
    view.send(action);
  }
  function rememberAdd(button: HTMLButtonElement, id: string) {
    if (state.entries.length) reorder.rememberFocus(undefined, () => field.current);
    else {
      button.focus({ preventScroll: true });
      starting(id);
    }
  }
  if (!state.group) return null;
  const suggestion = seed && view.offerSeed ? syncItemAction(seed) : undefined;
  const wait = <SettingSwitch label={t('library:groupWaitForMe')} checked={!state.ignoreWait} disabled={view.blocked}
    description={view.playbackFailed ? t('library:groupWaitHint') : undefined}
    onChange={wait => send({ type: 'ignoreWait', enabled: !wait })} />;
  const footer = <PageFooter ref={action} more={view.results?.next != null} loading={view.searching}
    error={view.searchError && t(view.searchError)} load={() => request(view.nextResults)} retry={() => request(view.retrySearch)} />;
  return <>
      {view.playbackFailed && view.error && <div className="room-recovery media-list">
        <RetryNotice message={t(view.error)} pending={state.pending} disabled={!!state.awaiting} retry={() => {
          const current = state.entries.find(entry => entry.queueId === state.currentId);
          if (current) starting(current.itemId);
          view.refresh();
        }} />
        {wait}
      </div>}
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
        {!view.playbackFailed && wait}
      </div>
      {!!view.visibleEntries.length && <ol className="list-rows" onKeyDown={moveMenuFocus}>{view.visibleEntries.map((entry, index) => {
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
      {seed && suggestion && <div className="list-shortcut">
        <ListOption icon={cardIcon[seed.type]} action="plus" label={suggestion.title} detail={suggestion.detail}
          aria-label={suggestion.label} title={suggestion.label} onClick={event => {
            rememberAdd(event.currentTarget, seed.id);
            view.add(seed);
          }} />
      </div>}
      <form className="library-search" role="search" onSubmit={event => {
        event.preventDefault();
        focusResult(false);
        submitted.current = document.activeElement !== field.current;
        void view.search();
      }}>
        <LibrarySearchFields ref={field} label={t('library:groupSearch')} value={view.term} onChange={view.setTerm}
          aria-describedby={view.searchError ? describedBy : undefined}
          submitDisabled={view.searching || !view.term.trim()} />
      </form>
      {view.show && <LibraryHeading dialog title={view.show.title} action={{ ref: back, label: t('library:groupResults'), run: view.backToResults }} />}
      {!!view.results?.entries.length && <ul ref={results} onKeyDown={moveMenuFocus}>{view.results.entries.map((entry, index) => {
        const series = entry.kind === 'series', { label, title, detail } = syncItemAction(entry, !!view.show);
        return <li key={entry.id}>
          <ListOption icon={cardIcon[entry.kind]} action={series ? 'chevron-right' : 'plus'} label={title} detail={detail}
            aria-label={label} title={label} disabled={!series && (!entry.playable || entry.missing)}
            onClick={event => {
              if (series) origin.current = { index, scrollTop: resultsPane()?.scrollTop };
              else rememberAdd(event.currentTarget, entry.id);
              view.selectResult(entry);
            }} />
        </li>;
      })}</ul>}
      {view.results && !view.results.entries.length && !view.searching && !view.searchError && <div ref={notice}>
        <EmptySearch title={t('library:groupNoMatches')} field={field} change={view.setTerm} />
      </div>}
      {view.searchError ? <div ref={notice} id={describedBy}>{footer}</div> : footer}
      </fieldset>
  </>;
}
