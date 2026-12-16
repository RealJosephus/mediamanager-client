import { Fragment, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { message as t } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import type { WorkspaceAction, WorkspaceControls, WorkspaceForm, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { BookmarkTransfer } from './bookmark-transfer';
import { formatBytes } from './download-size';
import { Icon } from './icon';
import { AnchoredPopover, ChoiceMenu } from './selection-controls';
import type { Execute } from './workspace-chrome';
import './browser-records.css';

type Panel = NonNullable<WorkspaceControls['panel']>;
type Actions = readonly WorkspaceAction[];

function RecordMenu({ name, actions, run }: { name: string; actions: Actions; run: Execute }) {
  const trigger = useRef<HTMLButtonElement>(null), [open, show] = useState(false);
  if (!actions.length) return null;
  const title = t('home:moreActions', { name });
  return <>
    <button className="record-more" ref={trigger} type="button" aria-label={title} title={title}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => show(true)}><Icon name="more" size={18} /></button>
    {open && <AnchoredPopover trigger={trigger} title={name} align="end" width={286} className="record-actions"
      onClose={() => show(false)}>
      {actions.map((action, index) => {
        const removeFile = action.download?.operation === 'delete';
        const clear = action.id === 'clearVisits';
        const remove = removeFile || action.id === 'removeBookmark' || (clear && !action.payload?.hours && !action.payload?.site);
        const icon = remove ? 'trash' : clear ? action.payload?.site ? 'globe' : 'clock'
          : action.id === 'edit' ? 'edit' : action.id === 'panel' ? 'settings' : 'close';
        return <button className="anchored-popover-item" type="button" key={index}
          disabled={action.disabled} data-danger={remove || undefined}
          onClick={() => { show(false); void run(action); }}>
          <Icon name={icon} size={17} />
          <span>{removeFile ? t('workspace:deleteFile') : action.label}</span>
        </button>;
      })}
    </AnchoredPopover>}
  </>;
}

function RecordFilter({ form, run }: { form: WorkspaceForm; run: Execute }) {
  const field = form.fields[0]!, input = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  // A refresh may acknowledge an earlier query while the user is still typing.
  useLayoutEffect(() => {
    const node = input.current;
    if (node && node !== document.activeElement && timer.current === undefined) node.value = field.value ?? '';
  }, [field.value]);
  function apply() {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (input.current) void run(form.submit, { [field.name]: input.current.value });
  }
  function clear() {
    input.current!.value = '';
    input.current!.focus();
    apply();
  }
  return <form className="browser-filter" role="search" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    apply();
  }}>
    <Icon name="search" size={17} />
    <input ref={input} name={field.name} defaultValue={field.value} placeholder={field.label} aria-label={field.label}
      dir="auto" spellCheck={false} autoCapitalize="off" enterKeyHint="search" onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.currentTarget.value) {
          event.preventDefault(); event.stopPropagation(); clear();
        }
      }} onChange={event => {
        clearTimeout(timer.current);
        timer.current = (event.nativeEvent as InputEvent).isComposing ? undefined : window.setTimeout(apply, 150);
      }} onCompositionEnd={apply} />
    <button type="button" aria-label={t('catalog:clear')} onClick={clear}><Icon name="close" size={16} /></button>
  </form>;
}

function moveBetweenRecords(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey ||
      !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const target = event.target as HTMLElement;
  if (!target.matches('.browser-filter input, button.record-open')) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.browser-filter input, button.record-open:enabled')];
  const next = rows[rows.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) { event.preventDefault(); next.focus(); }
}

export function RecordTools({ title, actions, run }: { title: string; actions: Actions; run: Execute }) {
  const tools = actions.filter(action => action.id !== 'folder');
  if (!tools.length) return null;
  const clear = tools.length === 1 && tools[0]?.id === 'clearDownloads' && tools[0];
  return <div className="record-tools">
    {clear ? <button className="record-clear" type="button" disabled={clear.disabled}
      onClick={() => void run(clear)}><Icon name="trash" size={16} />{clear.label}</button>
      : <RecordMenu name={title} actions={tools} run={run} />}
  </div>;
}

export function BrowserRecords({ kind, snapshot, panel, run }: {
  kind: 'history' | 'bookmarks' | 'downloads'; snapshot: WorkspaceSnapshot; panel: Panel; run: Execute;
}) {
  const { formatLocale, hourCycle } = useDeviceFormats();
  const day = useMemo(() => new Intl.DateTimeFormat(formatLocale, { dateStyle: 'medium' }), [formatLocale]);
  const clock = useMemo(() => new Intl.DateTimeFormat(formatLocale, {
    hour: '2-digit', minute: '2-digit', hourCycle: hourCycle === 'auto' ? undefined : hourCycle,
  }), [formatLocale, hourCycle]);
  const visits = new Map(kind === 'history' ? snapshot.history.map(item => [item.id, item] as const) : []);
  const bookmarks = new Map(kind === 'bookmarks' ? snapshot.bookmarks.map(item => [item.id, item] as const) : []);
  const downloads = new Map(kind === 'downloads' ? snapshot.downloads.map(item => [item.id, item] as const) : []);
  const filter = panel.forms?.find(form => form.submit.id === 'filter' && form.fields.length);
  const folders = panel.actions.filter(action => action.id === 'folder');
  const results = useRef<HTMLDivElement>(null);
  const focused = useRef<{ key: string; index: number }>(undefined);
  useLayoutEffect(() => {
    const previous = focused.current, list = results.current;
    if (!list || !previous || panel.rows.some(row => row.key === previous.key)) return;
    focused.current = undefined;
    // Removing the menu trigger can leave focus on the document beneath the dialog.
    if (document.activeElement !== document.body) return;
    const entries = list.querySelectorAll<HTMLElement>('.browser-record');
    const next = entries[Math.min(previous.index, entries.length - 1)];
    const fallback = list.closest('dialog')?.querySelector<HTMLElement>('.browser-filter input') ??
      list.closest('dialog')?.querySelector<HTMLElement>('header button');
    (next?.querySelector<HTMLElement>('button:enabled') ?? fallback)?.focus();
  }, [panel.rows]);
  const folder = folders.findIndex(item => item.pressed);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [filter?.fields[0]?.value, folder]);
  let lastDay: string | undefined;
  return <div className="browser-records" onKeyDown={moveBetweenRecords}>
    {filter && <RecordFilter form={filter} run={run} />}
    {!!folders.length && <ChoiceMenu label={t('workspace:folders')} hideLabel triggerIcon="folder" value={folder}
      choices={folders.map(({ label }, value) => ({ value, label }))} onChange={index => void run(folders[index]!)} />}
    <div className="record-results" ref={results}>
      {panel.rows.map((row, index) => {
        const visit = visits.get(row.key), bookmark = bookmarks.get(row.key), file = downloads.get(row.key);
        const date = visit && day.format(visit.visitedAt);
        const heading = date !== lastDay && date;
        lastDay = date;
        const open = row.actions.find(action => action.id === 'open');
        const url = visit?.url ?? bookmark?.url;
        const fileActions = row.actions.filter(action => action.download && action.download.operation !== 'delete');
        const other = row.actions.filter(action => action !== open && !fileActions.includes(action));
        const size = file && [formatBytes(file.receivedBytes, formatLocale),
          file.totalBytes && file.status === 'downloading' ? formatBytes(file.totalBytes, formatLocale) : ''].filter(Boolean).join(' / ');
        const text = <>
          {visit ? <time>{clock.format(visit.visitedAt)}</time> :
            <Icon name={file ? file.playableInClient ? 'film' : 'file' : 'bookmark'} size={19} />}
          <span className="record-label">
            <bdi>{row.title}</bdi>
            {file && row.notes ? <small>{row.notes} · {size}</small> :
              <small>{bookmark?.folder && <><bdi>{bookmark.folder}</bdi> · </>}<bdi dir="ltr">{url ?? row.detail}</bdi></small>}
            {file?.status === 'downloading' && <progress aria-label={row.title}
              max={file.totalBytes} value={file.totalBytes ? file.receivedBytes : undefined} />}
          </span>
        </>;
        return <Fragment key={row.key}>
          {heading && <h3>{heading}</h3>}
          <div className="browser-record" onFocusCapture={() => { focused.current = { key: row.key, index }; }}>
            {open ? <button className="record-open" type="button" disabled={open.disabled}
              title={[row.title, row.detail].filter(Boolean).join('\n')} onClick={() => void run(open)}>{text}</button>
              : <div className="record-open" title={row.detail}>{text}</div>}
            {fileActions.map(action => {
              const play = action.download?.operation === 'play';
              const name = t(play ? 'workspace:playFile' : 'workspace:readFile');
              return <button key={action.id} type="button" className="record-media" title={name}
                aria-label={name} aria-description={row.title} disabled={action.disabled} onClick={() => void run(action)}>
                <Icon name={play ? 'play' : 'book-open'} size={18} /></button>;
            })}
            <RecordMenu name={row.title} actions={other} run={run} />
          </div>
        </Fragment>;
      })}
      {!panel.rows.length && panel.empty && <p role="status">{panel.empty}</p>}
    </div>
    {panel.bookmarkImport && <BookmarkTransfer snapshot={snapshot} action={panel.bookmarkImport} run={run} />}
  </div>;
}
