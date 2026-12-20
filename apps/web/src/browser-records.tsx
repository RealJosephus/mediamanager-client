import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { message as t } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import type { WorkspaceAction, WorkspaceControls, WorkspaceForm, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { BookmarkTransfer } from './bookmark-transfer';
import { BookmarkFolders, BrowserLocation } from './browser-address';
import { MediaFileArtwork, MediaFileLabel, MediaFileName, MediaFileStatus } from './media-file-list';
import { SearchField } from './search-field';
import { Icon } from './icon';
import { EmptyState } from './empty-state';
import { HistorySwipe } from './history-swipe';
import { AnchoredPopover, menuButton, type MenuFocus } from './selection-controls';
import type { Execute } from './workspace-chrome';
import './browser-records.css';

type Panel = NonNullable<WorkspaceControls['panel']>;
type Actions = readonly WorkspaceAction[];

// Labels for actions on the clipboard and on local files belong to the host.
export function recordAction(action: WorkspaceAction): Pick<WorkspaceAction, 'label' | 'confirmation' | 'danger'> {
  if (action.copyAddress) return { label: t('workspace:copy'), confirmation: t('workspace:copyQuestion') };
  switch (action.download?.operation) {
    case 'delete': return { label: t('workspace:deleteFile'), confirmation: t('workspace:deleteQuestion'), danger: true };
    case 'play': return { label: t('workspace:playFile'), confirmation: t('workspace:playQuestion') };
    case 'read': return { label: t('workspace:readFile'), confirmation: t('workspace:readQuestion') };
    default: return action;
  }
}

// WebKit doesn't focus a button on tap. Give the dialog a stable place to return to.
export function recordClick(action: WorkspaceAction, run: Execute) {
  return (event: MouseEvent<HTMLButtonElement>) => {
    if (action.confirmation || action.copyAddress || action.download || action.pageDownload) event.currentTarget.focus({ preventScroll: true });
    void run(action);
  };
}

export function copyLink(url: string, label: string): WorkspaceAction {
  return { id: 'copy', label, icon: 'copy', copyAddress: url };
}

export function linkActions(snapshot: WorkspaceSnapshot, url: string, bookmarkId?: string, visitId?: string): WorkspaceAction[] {
  const labels = snapshot.controls?.chrome?.linkMenu;
  if (!labels) return [];
  const id = bookmarkId ?? snapshot.bookmarks.find(item => item.url === url)?.id;
  const items: WorkspaceAction[] = [
    { id: 'background', label: labels.background, icon: 'plus', payload: { url, recordId: bookmarkId ?? visitId } },
    copyLink(url, labels.copy),
    { id: 'edit', label: id ? labels.edit : labels.bookmark, icon: 'bookmark', payload: { url, id, recordId: visitId } },
  ];
  if (visitId) items.push({ id: 'removeVisit', label: labels.removeHistory, payload: { id: visitId, suggestion: true } });
  if (bookmarkId) items.push({ id: 'removeBookmark', label: labels.remove, payload: { id: bookmarkId } });
  return items;
}

type Entry = (index: number) => HTMLElement | null | undefined;

// A tap should not highlight the next row or bring the keyboard back on an empty list.
function focusRecord(target: HTMLElement | null | undefined, options?: FocusOptions) {
  if (target && !target.closest('.workspace[data-touch]')) target.focus(options);
}

// The storage write can finish before React removes the focused row.
export function useRemovalFocus(keys: readonly string[], entry: Entry, fallback: () => HTMLElement | null | undefined,
  hasUndo = false) {
  const focused = useRef<{ key?: string; index: number }>(undefined);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || (previous.key === undefined ? hasUndo : keys.includes(previous.key))) return;
    focused.current = undefined;
    if (document.activeElement !== document.body) return;
    focusRecord(entry(Math.min(previous.index, keys.length - 1)) ?? fallback());
  }, [keys, hasUndo]);
  return (key?: string, index = focused.current?.index ?? 0) => { focused.current = { key, index }; };
}

// Keep focus in the list the user acted on, including after a filter.
export function useRecordFocus(keys: readonly string[], entry: Entry,
  fallback: () => HTMLElement | null | undefined, undo: NonNullable<WorkspaceControls['chrome']>['historyUndo'], run: Execute) {
  const lastRemoved = useRef<string>(undefined);
  const restoring = useRef<{ keys: Set<string>; origin: Element | null }>(undefined);
  const undoButton = useRef<HTMLButtonElement>(null);
  const execute: Execute = (action, data) => {
    if ((action.id === 'removeVisit' || action.id === 'removeBookmark') && typeof action.payload?.id === 'string') {
      lastRemoved.current = action.payload.id;
    } else if (action.id === 'forgetClosed' && typeof action.payload?.tabId === 'string') {
      lastRemoved.current = action.payload.tabId;
    }
    if (action !== undo?.action) return run(action, data);
    if (restoring.current) return;
    const pending = { keys: new Set(keys), origin: document.activeElement };
    restoring.current = pending;
    const result = run(action);
    if (!result) restoring.current = undefined;
    else void result.then(applied => { if (!applied && restoring.current === pending) restoring.current = undefined; });
    return result;
  };
  useLayoutEffect(() => {
    const pending = restoring.current;
    if (pending && !undo) {
      restoring.current = undefined;
      // Do not steal focus if the user moved on during the storage write.
      if (document.activeElement !== document.body && document.activeElement !== pending.origin) return;
      let index = lastRemoved.current ? keys.indexOf(lastRemoved.current) : -1;
      if (index < 0) index = keys.findIndex(key => !pending.keys.has(key));
      if (index >= 0) focusRecord(entry(index));
    }
  }, [keys, undo]);
  const remember = useRemovalFocus(keys, entry, () => undoButton.current ?? fallback(), !!undo);
  return {
    execute, remember,
    notice: undo && <div className="history-undo" role="status">
      <span>{undo.message}</span>
      <button ref={undoButton} type="button" aria-keyshortcuts="Control+z Meta+z" aria-label={undo.action.label} title={undo.action.label}
        onFocus={() => remember()}
        onClick={() => void execute(undo.action)}><Icon name="reply" size={18} /><span>{undo.action.label}</span></button>
    </div>,
  };
}

// A modified link activation must not navigate the active tab or dismiss a filtered list.
export function browserLink(actions: Actions, run: Execute, open: (event: MouseEvent<HTMLButtonElement>) => void) {
  const background = actions.find(item => item.id === 'background' || item.id === 'reopenBackground');
  if (!background) return { onClick: open };
  const openTab = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    // A closed tab carries a navigation stack. Its foreground action restores that stack too.
    if (event.shiftKey && background.id === 'reopenBackground') open(event);
    else void run(event.shiftKey ? { ...background, id: 'open' } : background);
  };
  return {
    onMouseDown(event: MouseEvent<HTMLButtonElement>) {
      if (event.button === 1 || event.button === 0 && (event.ctrlKey || event.metaKey)) event.preventDefault();
    },
    onAuxClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.button === 1) openTab(event);
    },
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.ctrlKey || event.metaKey) openTab(event);
      else open(event);
    },
  };
}

export function RecordMenu({ name, actions, run, children, className, onFocus, swipe, contextTrigger, fileName, header, description }: {
  name: string; actions: Actions; run: Execute; children?: ReactNode; className?: string; onFocus?(): void;
  fileName?: boolean; header?: ReactNode; description?: string;
  swipe?: string; contextTrigger?: RefObject<HTMLButtonElement | null>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, show] = useState<{ point?: { x: number; y: number }; focus: MenuFocus }>();
  const removeRow = actions.find(item => ['removeVisit', 'forgetClosed', 'removeBookmark'].includes(item.id));
  if (!actions.length && !children) return null;
  const title = t('home:moreActions', { name });
  function openMenu(row: HTMLElement, point?: { x: number; y: number }) {
    if (contextTrigger) trigger.current = row.querySelector('button');
    trigger.current?.focus({ preventScroll: true });
    show({ point, focus: point ? 'panel' : 'first' });
  }
  const row = <div className={className ?? 'record-menu'} onFocusCapture={onFocus} onContextMenu={event => {
    if (!actions.length || (event.target as Element).closest('.record-actions')) return;
    event.preventDefault();
    openMenu(event.currentTarget, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
  }} onKeyDown={event => {
    if (open || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (actions.length && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation(); openMenu(event.currentTarget);
    } else if (removeRow && event.key === 'Delete') {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) void run(removeRow);
    }
  }}>
    {children}
    {!!actions.length && !contextTrigger && <button className="record-more" ref={trigger} type="button" aria-label={title} title={title}
      aria-description={description} aria-expanded={!!open} {...menuButton((_, focus) => show({ focus }))}><Icon name="more" size={18} /></button>}
    {open && <AnchoredPopover trigger={trigger} title={name} point={open.point} align="end" width={264} className="record-actions"
      header={header ?? (fileName ? <MediaFileName name={name} /> : undefined)}
      hideHeader={!children} centerCompact="short" menuFocus={open.focus} onClose={() => show(undefined)}>
      {actions.map((action, index) => {
        const { label, danger } = recordAction(action);
        const clear = action.id === 'clearVisits';
        const remove = action === removeRow || danger || (clear && !action.payload?.hours && !action.payload?.site);
        const icon = remove ? 'trash' : action.icon ? action.icon : clear ? action.payload?.site ? 'globe' : 'clock'
          : action.id === 'edit' || action.id === 'editScript' ? 'edit' : action.id === 'checkScript' ? 'reload'
          : action.id === 'panel' ? 'settings' : action.id === 'extension' ? 'play' : 'close';
        return <button className="anchored-popover-item" type="button" key={index}
          disabled={action.disabled} data-danger={remove || undefined}
          onClick={() => {
            if (contextTrigger && action.id === 'edit') contextTrigger.current = trigger.current;
            show(undefined); void run(action);
          }}>
          <Icon name={icon} size={17} />
          <span>{label}</span>
        </button>;
      })}
    </AnchoredPopover>}
  </div>;
  return swipe && removeRow ? <HistorySwipe label={swipe} remove={() => void run(removeRow)}>{row}</HistorySwipe> : row;
}

const focusableRecord = 'button.record-open:enabled, .browser-record:not(:has(button.record-open:enabled)) > button.record-more:enabled';

export function BrowserFilter({ submit, ...input }: ComponentProps<'input'> & {
  label: string; clear(): void; submit(): void;
}) {
  return <form className="browser-filter" role="search" autoComplete="off" onSubmit={event => {
    event.preventDefault(); submit();
  }}>
    <Icon name="search" size={17} />
    <SearchField dir="auto" spellCheck={false} autoCapitalize="off" {...input} />
  </form>;
}

function RecordFilter({ form, run }: { form: WorkspaceForm; run: Execute }) {
  const field = form.fields[0]!, input = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const enterResults = useRef(false);
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  // A refresh may acknowledge an earlier query while the user is still typing.
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    if (node !== document.activeElement && timer.current === undefined) node.value = field.value ?? '';
    if (enterResults.current && node === document.activeElement && node.value.trim() === (field.value ?? '')) {
      enterResults.current = false;
      node.closest('.space-sheet')?.querySelector<HTMLElement>(focusableRecord)?.focus();
    }
  }, [field.value]);
  function apply() {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (input.current) void run(form.submit, { [field.name]: input.current.value });
  }
  function clear() {
    enterResults.current = false;
    input.current!.value = '';
    input.current!.focus();
    apply();
  }
  return <BrowserFilter ref={input} label={field.label} name={field.name} defaultValue={field.value} clear={clear} submit={apply}
    onBlur={() => { enterResults.current = false; }}
    onKeyDown={event => {
      if (event.key === 'ArrowDown' && !event.altKey && !event.metaKey && !event.ctrlKey &&
        event.currentTarget.value.trim() !== (field.value ?? '')) {
        // Enter must never open the old first result during the filter debounce.
        event.preventDefault();
        enterResults.current = true;
        if (timer.current !== undefined) apply();
      } else moveBetweenRecords(event);
    }} onChange={event => {
      enterResults.current = false;
      clearTimeout(timer.current);
      timer.current = (event.nativeEvent as InputEvent).isComposing ? undefined : window.setTimeout(apply, 150);
    }} onCompositionEnd={apply} />;
}

function moveBetweenRecords(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey ||
      !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const target = event.target as HTMLElement;
  const selector = '.browser-filter input, ' + focusableRecord;
  if (!target.matches(selector)) return;
  const rows = [...(target.closest('.space-sheet') ?? event.currentTarget).querySelectorAll<HTMLElement>(selector)];
  const next = rows[rows.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) { event.preventDefault(); next.focus(); }
}

function filterForm(panel: Panel) {
  return panel.forms?.find(form => form.submit.id === 'filter' && form.fields.length);
}

export function RecordTools({ panel, actions, run }: { panel: Panel; actions: Actions; run: Execute }) {
  const filter = filterForm(panel);
  const folders = actions.filter(action => action.id === 'folder');
  const tools = actions.filter(action => action.id !== 'folder');
  const clear = tools.length === 1 && tools[0]?.id === 'clearDownloads' && tools[0];
  return <>
    {!!folders.length && <BookmarkFolders labels={folders.map(item => item.label)}
      selected={folders.findIndex(item => item.pressed)} select={index => void run(folders[index]!)} />}
    {!!tools.length && <div className="record-tools">
      {clear ? <button className="record-clear" type="button" disabled={clear.disabled} title={clear.label} aria-label={clear.label}
        onClick={recordClick(clear, run)}><Icon name="trash" size={16} /><span>{clear.label}</span></button>
        : <RecordMenu name={panel.title} actions={tools} run={run} />}
    </div>}
    {filter && <RecordFilter form={filter} run={run} />}
  </>;
}

function recordScroller(list: HTMLElement) {
  return getComputedStyle(list).overflowY === 'visible' ? list.closest<HTMLElement>('[data-scroll]') ?? list : list;
}

// The editor replaces the whole sheet. Restore the list after its dialog has opened
// and its initial filter focus has been applied, without changing later refreshes.
export function useRecordReturn(snapshot: WorkspaceSnapshot | undefined, panel: Panel | undefined) {
  const sheet = snapshot?.controls?.chrome?.activeSheet, profile = snapshot?.activeProfileId;
  const results = useRef<HTMLDivElement>(null);
  const origin = useRef<{ sheet: typeof sheet; profile: typeof profile; key: string; index: number; top: number }>(undefined);
  useLayoutEffect(() => {
    if (sheet === 'bookmark-editor') return;
    const previous = origin.current, list = results.current;
    origin.current = undefined;
    if (!previous || !list || previous.sheet !== sheet || previous.profile !== profile) return;
    const index = panel?.rows.findIndex(row => row.key === previous.key) ?? -1;
    const rows = list.querySelectorAll<HTMLElement>('.browser-record');
    const row = rows[index < 0 ? Math.min(previous.index, rows.length - 1) : index];
    const menu = row?.querySelector<HTMLButtonElement>('.record-more');
    if (!row || !menu) return;
    recordScroller(list).scrollTop = previous.top;
    focusRecord(menu, { preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [sheet, profile]);
  function remember(key: string, index: number) {
    if (results.current) origin.current = { sheet, profile, key, index, top: recordScroller(results.current).scrollTop };
  }
  return { results, remember };
}

export function BrowserRecords({ kind, snapshot, panel, run, navigation, openFolder }: {
  kind: 'history' | 'bookmarks' | 'downloads'; snapshot: WorkspaceSnapshot; panel: Panel; run: Execute;
  openFolder?(profileId: string, id: string): void;
  navigation: ReturnType<typeof useRecordReturn>;
}) {
  const { formatLocale, hourCycle } = useDeviceFormats();
  const listId = useId();
  const day = useMemo(() => new Intl.DateTimeFormat(formatLocale, { dateStyle: 'medium' }), [formatLocale]);
  const clock = useMemo(() => new Intl.DateTimeFormat(formatLocale, {
    hour: '2-digit', minute: '2-digit', hourCycle: hourCycle === 'auto' ? undefined : hourCycle,
  }), [formatLocale, hourCycle]);
  const visits = new Map(kind === 'history' ? snapshot.history.map(item => [item.id, item] as const) : []);
  const bookmarks = new Map(kind === 'bookmarks' ? snapshot.bookmarks.map(item => [item.id, item] as const) : []);
  const downloads = new Map(kind === 'downloads' ? snapshot.downloads.map(item => [item.id, item] as const) : []);
  const filter = filterForm(panel);
  const folder = panel.actions.find(action => action.id === 'folder' && action.pressed)?.payload?.name;
  const { results } = navigation;
  const records = useRecordFocus(panel.rows.map(row => row.key),
    index => results.current?.querySelectorAll<HTMLElement>('.browser-record')[index]?.querySelector<HTMLElement>('button:enabled'),
    () => results.current?.closest('.space-sheet')?.querySelector<HTMLElement>('.browser-filter input') ??
      results.current?.closest('dialog')?.querySelector<HTMLElement>('header button'),
    kind === 'history' ? snapshot.controls?.chrome?.historyUndo ?? snapshot.controls?.chrome?.bookmarkUndo :
      kind === 'bookmarks' ? snapshot.controls?.chrome?.bookmarkUndo : undefined, run);
  useLayoutEffect(() => {
    if (results.current) recordScroller(results.current).scrollTop = 0;
  }, [filter?.fields[0]?.value, folder]);
  let lastDay: string | undefined;
  const rows =
    <div className="record-results" ref={results}>
      {panel.rows.map((row, index) => {
        const visit = visits.get(row.key), bookmark = bookmarks.get(row.key), file = downloads.get(row.key);
        const downloading = file?.status === 'downloading';
        const problem = file?.status === 'failed' || file?.status === 'missing';
        const time = downloading ? undefined : visit?.visitedAt ?? file?.startedAt;
        const date = time && Number.isFinite(new Date(time).getTime()) ? day.format(time) : undefined;
        const heading = date !== lastDay && date;
        lastDay = date;
        const url = visit?.url ?? bookmark?.url;
        const fileActions = row.actions.filter(action => action.download && action.download.operation !== 'delete');
        const reveal: WorkspaceAction | undefined = openFolder && file?.status === 'completed' && file.profileId === snapshot.activeProfileId
          ? { id: 'openDownloadFolder', label: t('player:openFolder'), icon: 'folder' } : undefined;
        const open = fileActions[0] ?? row.actions.find(action => action.id === 'go' || action.id === 'open') ?? reveal;
        const media = open?.download?.operation;
        const mediaLabel = file && open ? recordAction(open).label : undefined;
        const other = row.actions.filter(action => action !== open && !fileActions.includes(action));
        if (reveal) other.unshift(reveal);
        const actions = url ? [...linkActions(snapshot, url, bookmark?.id, visit?.id).slice(0, bookmark ? 2 : 3), ...other] : other;
        const execute: Execute = action => {
          if (file && action === reveal) return openFolder?.(file.profileId, file.id);
          if (action.id === 'edit') navigation.remember(row.key, index);
          return records.execute(action);
        };
        const labelId = file ? listId + '-' + index : undefined;
        const fileIcon = media === 'read' ? 'book-open' : downloading ? 'download' : problem ? 'warning' : reveal ? 'folder' : 'file';
        const rowClass = file ? 'record-open media-file-open' : 'record-open';
        const folderName = !folder && bookmark?.folder;
        const text = file ? <>
          <MediaFileArtwork>{media !== 'play' && <Icon name={fileIcon} size={21} />}</MediaFileArtwork>
          <MediaFileLabel labelId={labelId} title={row.title} fileName subtitle={row.detail}>
            <MediaFileStatus bytes={file.receivedBytes} total={downloading ? file.totalBytes : undefined} progress={downloading ? row.title : undefined}>
              {row.notes}
            </MediaFileStatus>
          </MediaFileLabel>
        </> : <>
          {visit ? <time>{clock.format(visit.visitedAt)}</time> : <Icon name="bookmark" size={19} />}
          <span className="record-label">
            <bdi>{row.title}</bdi>
            {url ? <small className="record-location"><BrowserLocation url={url} />
                {folderName && <span className="record-folder"><Icon name="folder" size={12} /><bdi>{folderName}</bdi></span>}
              </small> : <small dir="ltr">{row.detail}</small>}
          </span>
        </>;
        return <Fragment key={row.key}>
          {heading && <h3>{heading}</h3>}
          <RecordMenu className="browser-record" name={row.title} swipe={url ? snapshot.controls?.chrome?.linkMenu?.delete : undefined}
            actions={actions} run={execute} fileName={!!file}
            onFocus={() => records.remember(row.key, index)}>
            {open ? <button className={rowClass} type="button" disabled={open.disabled}
              aria-label={mediaLabel} aria-description={url} aria-describedby={labelId}
              title={[mediaLabel, row.title, row.detail].filter(Boolean).join('\n')} {...browserLink(actions, run, recordClick(open, execute))}>
              {text}
            </button> : <div className={rowClass} data-error={problem || undefined} title={[row.title, row.detail].filter(Boolean).join('\n')}>{text}</div>}
            {fileActions.slice(1).map(action => {
              const play = action.download?.operation === 'play';
              const { label: name } = recordAction(action);
              return <button key={action.id} type="button" className="record-media" title={name}
                aria-label={name} aria-describedby={labelId} disabled={action.disabled} onClick={recordClick(action, run)}>
                <Icon name={play ? 'play' : 'book-open'} size={18} /></button>;
            })}
          </RecordMenu>
        </Fragment>;
      })}
      {!panel.rows.length && panel.empty && <EmptyState title={panel.empty}
        icon={filter?.fields[0]?.value ? 'search' : kind === 'bookmarks' ? 'bookmark' : kind === 'downloads' ? 'download' : 'history'} />}
    </div>;
  return <div className="browser-records" data-links={kind !== 'downloads' || undefined} onKeyDown={moveBetweenRecords}>
    {panel.bookmarkImport ? <div className="bookmark-list" data-scroll>
      {rows}
      <BookmarkTransfer snapshot={snapshot} action={panel.bookmarkImport} run={run} />
    </div> : rows}
    {records.notice}
  </div>;
}
