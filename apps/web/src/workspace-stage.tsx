import { message as localText, pluginLabel } from '@mediamanager/i18n';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import type { PagePresentation } from './viewport-media';
import { fitViewport, useWindowAppearance } from './window-appearance';
import type { DownloadBook } from './local-reader';
import { Icon } from './transport';
import { Confirmation, Modal } from './modal';
import { CertificatePrompt } from './certificate-prompt';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { useHostAirspace } from './host-airspace';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { WorkspaceAction, WorkspaceControls, WorkspaceForm, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import type { ScriptPrompt, ScriptServices } from '@mediamanager/host-core/web-scripts';
import type { ActiveWorkspace, SelectedDownload, WorkspaceCatalog } from './native-workspace';
import { VideoShaderControls, WorkspaceVideoShaderControls } from './video-shader-controls';
import './workspace.css';
import { WorkspaceFilters } from './workspace-filters';
import { BookmarkEditor } from './browser-address';
import { BookmarkTransfer } from './bookmark-transfer';
import { BrowserRecords, isRecordSheet, recordAction, recordClick, RecordMenu, RecordTools, useRecordReturn } from './browser-records';

function workspaceFailure(error: unknown, fallback: 'workspace:actionFailed' | 'workspace:openFailed' | 'workspace:updateFailed') {
  if (error instanceof Error && error.name === 'WorkspaceMessage' && error.message.trim() && error.message.length <= 1024) {
    return error.message;
  }
  return localText(fallback);
}

import { WorkspaceHome, WorkspaceToolbar, type Execute } from './workspace-chrome';

function Controls({ actions, run }: { actions?: readonly WorkspaceAction[]; run: Execute }) {
  return actions?.map((action, index) => <button key={action.id + '-' + index} type="button" className="secondary" disabled={action.disabled}
    data-dismiss={action.id === 'panel' || undefined} aria-pressed={action.pressed} onClick={recordClick(action, run)}>{recordAction(action).label}</button>);
}

type Panel = NonNullable<WorkspaceControls['panel']>;
function ManagementRows({ panel, run }: { panel: Panel; run: Execute }) {
  return <div className="browser-management">{panel.rows.map(row => {
    const profile = row.actions.find(item => item.id === 'profile');
    const toggle = row.actions.find(item => item.id === 'enableScript' || item.id === 'extension' && item.pressed !== undefined);
    const actions = row.actions.filter(action => action !== profile && action !== toggle);
    const labels = <span className="management-name"><bdi>{row.title}</bdi>{row.detail && <small>{row.detail}</small>}</span>;
    const icon = <Icon name="user" size={18} />;
    return <RecordMenu key={row.key} className="management-row" name={row.title} actions={actions} run={run}>
      {profile ? profile.pressed ?
        <div className="profile-choice" aria-current="true">{icon}{labels}<Icon name="check" size={18} /></div> :
        <button type="button" className="profile-choice" disabled={profile.disabled} onClick={() => void run(profile)}>
          {icon}{labels}<Icon name="chevron-right" size={16} /></button> :
        toggle ? <SettingSwitch label={row.title} description={row.detail} checked={toggle.pressed ?? !toggle.payload?.enabled}
          disabled={toggle.disabled} onChange={() => void run(toggle)} /> : labels}
    </RecordMenu>;
  })}</div>;
}

function ClearBrowsingData({ panel, run }: { panel: Panel; run: Execute }) {
  const { range, ranges, limited, manage, submit, status } = panel.removal!;
  const [hours, setHours] = useState(1);
  const [selected, select] = useState(['history', 'cache']);
  const allKinds = ['cookies', 'storage', 'cache'].every(kind => panel.rows.some(row => row.key === kind));
  const options = panel.rows.filter(row => !row.key.startsWith('site-') && (!allKinds || row.key !== 'all')).map(row => {
    const action = row.actions.find(item => !item.payload?.site && (item.payload?.hours ?? 0) === hours);
    const disabled = !action || !!action.disabled;
    return { ...row, disabled, detail: action ? row.detail : limited, checked: !disabled && selected.includes(row.key) };
  });
  const targets = panel.rows.filter(row => row.key.startsWith('site-'));
  const history = panel.rows.find(row => row.key === 'history')?.actions.find(item => item.payload?.site);
  const checked = options.filter(row => row.checked);
  const choice = ranges.find(entry => entry.value === hours)!;
  function toggle(key: string) {
    if (selected.includes(key)) return select(selected.filter(kind => kind !== key));
    const local = (kind: string) => kind === 'history' || kind === 'downloads';
    const keep = (kind: string) => local(key) || local(kind) || (kind !== 'all' && key !== 'all');
    select([...selected.filter(keep), key]);
  }
  return <div className="browser-data">
    <ChoiceMenu<number> label={range} value={hours} onChange={setHours} choices={ranges} />
    <div className="browser-data-list">
      {options.map(row => <button type="button" key={row.key} role="checkbox" aria-label={row.title}
        aria-description={row.detail} aria-checked={row.checked} disabled={row.disabled} onClick={() => toggle(row.key)}>
        <i>{row.checked && <Icon name="check" />}</i>
        <span>{row.title}<small>{row.detail}</small></span>
      </button>)}
    </div>
    <div className="browser-data-submit">
      <span role="status">{status}</span>
      <button type="button" className="primary" disabled={!checked.length} onClick={() => run({
        ...submit, confirmation: choice.confirm, payload: { ...submit.payload, hours: hours || undefined, kinds: checked.map(row => row.key) },
      })}>{submit.label}</button>
    </div>
    {(targets.length > 0 || history) && <details>
      <summary>{manage}</summary>
      {history && <div className="workspace-row"><h3>{options.find(item => item.key === 'history')?.title}</h3>
        <Controls actions={[history]} run={run} /></div>}
      {targets.map(row => <div key={row.key} className="workspace-row">
        <div><h3>{row.title}</h3><p>{row.detail}</p></div><Controls actions={row.actions} run={run} />
      </div>)}
    </details>}
  </div>;
}

function ScriptImport({ url, profile, finish, load, run }: {
  url: string; profile: string; finish: WorkspaceAction; load: NonNullable<ActiveWorkspace['importUserscript']>; run: Execute;
}) {
  const [address, setAddress] = useState(url);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setAddress(url);
    setFeedback(undefined);
    setPending(false);
    if (url) input.current?.scrollIntoView({ block: 'nearest' });
    return () => { request.current?.abort(); request.current = undefined; };
  }, [url, profile]);
  useLayoutEffect(() => {
    if (input.current && document.activeElement !== input.current) input.current.scrollLeft = 0;
  }, [address, pending]);
  async function review() {
    if (request.current || !address.trim()) return;
    const operation = request.current = new AbortController();
    setPending(true);
    setFeedback(undefined);
    try {
      const state = await load(profile, address.trim(), operation.signal);
      if (operation.signal.aborted || state === 'cancelled') return;
      if (state === 'installed') {
        await run(finish);
        setAddress('');
        setFeedback({ text: finish.label });
      } else if (state === 'unchanged') setFeedback({ text: localText('workspace:scriptUnchanged') });
      else setFeedback({ error: true, text: state === 'invalid' ? localText('workspace:invalidScriptUrl') :
        state === 'unavailable' ? localText('workspace:scriptUnavailable') : state === 'tooLarge' ? localText('workspace:scriptTooLarge') :
        state === 'conflict' ? localText('workspace:scriptConflict') :
        state === 'unsupportedGrant' ? localText('workspace:scriptUnsupported') : localText('workspace:scriptFailed') });
    } catch {
      if (!operation.signal.aborted) setFeedback({ error: true, text: localText('workspace:scriptFailed') });
    } finally {
      if (request.current === operation) { request.current = undefined; setPending(false); }
    }
  }
  return <form className="script-import" onSubmit={event => { event.preventDefault(); void review(); }}>
    <label>{localText('workspace:scriptUrl')}
      <input ref={input} dir="ltr" type="url" required autoComplete="off" autoCorrect="off" autoCapitalize="off"
        spellCheck={false} readOnly={pending} placeholder="https://…/script.user.js" value={address}
        onChange={event => { setAddress(event.target.value); setFeedback(undefined); }} />
    </label>
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    {pending ? <div><span role="status">{localText('workspace:scriptLoading')}</span>
      <button type="button" className="secondary" onClick={() => request.current?.abort()}>{localText('common:cancel')}</button></div> :
      !!address.trim() && <button className="primary workspace-submit" type="submit">{localText('workspace:reviewScript')}</button>}
  </form>;
}

function Fields({ form, run, snapshot }: { form: WorkspaceForm; run: Execute; snapshot?: WorkspaceSnapshot }) {
  const values = useRef<Record<string, string>>({});
  if (form.submit.id === 'bookmark' && snapshot) return <BookmarkEditor form={form} run={run} snapshot={snapshot} />;
  return <form autoComplete="off" onSubmit={event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget).entries()) as Record<string, string>;
    values.current = {};
    if (document.activeElement instanceof HTMLInputElement && document.activeElement.form === event.currentTarget) {
      document.activeElement.blur();
    }
    run(form.submit, data);
  }}>
    {form.fields.map(field => field.multiline ? <textarea key={field.name} name={field.name} aria-label={field.label}
      placeholder={field.label} autoFocus={field.focus} required={field.required} spellCheck={false}
      defaultValue={field.value} autoCapitalize="off" autoCorrect="off" dir="ltr" /> :
      <input key={field.name} name={field.name} aria-label={field.label} placeholder={field.label}
      autoFocus={field.focus} required={field.required} spellCheck={false} defaultValue={field.value} autoCapitalize="off"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        delete values.current[field.name];
        event.currentTarget.value = field.value ?? '';
        event.currentTarget.blur();
      }}
      onFocus={event => event.currentTarget.select()} onInput={event => { values.current[field.name] = event.currentTarget.value; }}
      ref={node => {
        if (node && node !== document.activeElement && !Object.hasOwn(values.current, field.name)) node.value = field.value ?? '';
      }} />)}
    <button className="primary workspace-submit" disabled={form.submit.disabled} type="submit">{form.submit.label}</button>
  </form>;
}

export function WorkspaceStage({ catalog, pluginId, initialMedia, style, onLeave, onPlay, onRead, suspended }: {
  initialMedia?: string;
  onRead(file: DownloadBook): void;
  onPlay(resume: () => Promise<void>, signal: AbortSignal): void; suspended: boolean;
  catalog: WorkspaceCatalog; pluginId: string; style?: CSSProperties; onLeave(): void;
}) {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ action: WorkspaceAction; data?: Record<string, string>; file?: SelectedDownload }>();
  const filePrompt = useRef(0);
  const [shaderDrawer, openShaders] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const [prompts, setPrompts] = useState<{ prompt: ScriptPrompt; answer(value: boolean): void }[]>([]);
  const question = prompts[0];
  const paused = useRef(false), opener = useRef<HTMLElement | null>(null);
  const [page, setPage] = useState<PagePresentation>();
  const viewport = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLElement>(null);
  useLayoutEffect(() => fitViewport(workspace.current!), []);
  const owner = useRef<ActiveWorkspace | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const dispatch = useRef<Execute>(() => {});
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    let timer: number | undefined;
    let interval = 450;
    let pending = Promise.resolve();
    function enqueue(action?: WorkspaceAction, data?: Record<string, string>) {
      clearTimeout(timer);
      if (paused.current) return;
      let succeeded = false;
      pending = pending.then(async () => {
        const active = owner.current;
        if (!active || signal.aborted || paused.current) return;
        try {
          const next = action ? await active.session.executeAction(action.id, { ...action.payload, ...data })
            : await active.session.getSnapshot();
          if (!signal.aborted && !paused.current) {
            const tab = next.tabs.find(row => row.tabId === next.activeTabId);
            interval = next.controls?.chrome?.savingPower && !tab?.loading && !tab?.video && !next.controls.chrome.findBar?.open
              && !next.downloads.some(item => item.status === 'downloading') ? 1200 : 450;
            if (tab && !tab.crashed && !tab.loading && !next.controls?.panel && active.pageState) {
              void active.pageState(tab.tabId).then(value => {
                if (value && !signal.aborted && !paused.current && owner.current === active) setPage(value);
              });
            } else setPage(undefined);
            if (action) setError('');
            setSnapshot(next);
            succeeded = true;
          }
        } catch (reason) {
          if (!signal.aborted && !paused.current) {
            setError(workspaceFailure(reason, action ? 'workspace:actionFailed' : 'workspace:updateFailed'));
          }
        }
      });
      const scheduled = pending;
      void pending.then(() => {
        if (scheduled === pending && !signal.aborted && !paused.current) timer = window.setTimeout(() => enqueue(), interval);
      });
      return scheduled.then(() => succeeded);
    }
    dispatch.current = enqueue;
    refresh.current = () => enqueue();
    window.addEventListener('host-web-display', () => refresh.current(), { signal });
    const authorize: ScriptServices['confirm'] = (prompt, source) => new Promise(resolve => {
      if (signal.aborted || source.aborted) { resolve(false); return; }
      function cancel() { answer(false); }
      function answer(allowed: boolean) {
        signal.removeEventListener('abort', cancel);
        source.removeEventListener('abort', cancel);
        setPrompts(items => items.filter(item => item.answer !== answer));
        resolve(allowed && !signal.aborted && !source.aborted);
      }
      signal.addEventListener('abort', cancel, { once: true });
      source.addEventListener('abort', cancel, { once: true });
      setPrompts(items => [...items, { prompt, answer }]);
    });
    void catalog.open(pluginId, signal, authorize, initialMedia, () => {
      if (!signal.aborted) { controller.abort(); onLeave(); }
    }).then(active => {
      if (!signal.aborted) { owner.current = active; enqueue(); }
    }, reason => { if (!signal.aborted) setError(workspaceFailure(reason, 'workspace:openFailed')); });
    return () => { controller.abort(); owner.current = undefined; clearTimeout(timer); };
  }, [catalog, pluginId, initialMedia]);
  const ui = snapshot?.controls;
  const panel = ui?.panel;
  const tabId = snapshot?.activeTabId;
  const tab = snapshot?.tabs.find(item => item.tabId === tabId);
  const certificate = tabId && !panel && !question && !confirm && !suspended && !leaving &&
    owner.current?.certificate?.(tabId);
  useEffect(() => { openShaders(current => current === tabId ? current : undefined); }, [tabId]);
  const shaderTarget = tabId && tab?.video?.target === 'webgpu-canvas' ? owner.current?.shaderTarget?.(tabId) : undefined;
  const activePage = !suspended && !leaving && !tab?.crashed && !tab?.loading && page?.tabId === tabId ? page : undefined;
  const fullscreen = !!activePage?.fullscreen;
  useWindowAppearance(!suspended && !leaving ? fullscreen ? 'video' : 'canvas' : undefined, fullscreen,
    { edgeLocked: fullscreen || !!activePage?.theater, orientation: activePage?.orientation });
  const airspace = useHostAirspace(owner.current, viewport, leaving || tab?.crashed || tab?.url === 'about:blank' ? undefined : tabId,
    !!(panel || confirm || question || certificate), suspended);
  useLayoutEffect(() => {
    if (!suspended && paused.current) {
      paused.current = false;
      refresh.current();
      opener.current?.focus({ preventScroll: true });
    }
  }, [suspended]);
  const run: Execute = (action, data) => {
    if (action.disabled) return;
    const attempt = ++filePrompt.current;
    if (catalog.privateWindow && (action.id === 'exitPrivate' || (action.id === 'close' && snapshot?.tabs.length === 1))) {
      void leave();
      return;
    }
    if (action.id === 'createProfile' && action.payload?.ephemeral && owner.current?.newPrivateWindow) {
      void owner.current.newPrivateWindow().catch(() => setError(localText('workspace:actionFailed')));
      return;
    }
    if (action.copyAddress) {
      try {
        const url = new URL(action.copyAddress);
        if (url.username || url.password || !['https:', 'http:'].includes(url.protocol) || url.href.length > 32768) {
          throw Error(localText('workspace:invalidAddress'));
        }
        setConfirm({ action: { id: action.id, ...recordAction(action), copyAddress: url.href } });
      } catch { setError(localText('workspace:invalidAddress')); }
    } else if (action.pageDownload) {
      const transfer = action.pageDownload;
      if (transfer.tabId !== tabId || !owner.current?.downloadTarget) return;
      setConfirm({ action: { id: action.id, payload: action.payload, pageDownload: transfer,
        label: localText('workspace:download'), confirmation: localText('workspace:downloadQuestion') }, data });
    } else if (action.download) {
      setError('');
      const { download } = action, active = owner.current;
      const row = snapshot?.downloads.find(item => item.profileId === download.profileId && item.id === download.id);
      if (!active || !row || row.status !== 'completed' || snapshot?.activeProfileId !== row.profileId) {
        setError(localText('library:downloadError')); return;
      }
      if (download.operation !== 'delete') opener.current = document.activeElement as HTMLElement | null;
      void active.inspectDownload(row, download.operation).then(file => {
        if (attempt !== filePrompt.current || active !== owner.current) return;
        setConfirm({ action: { id: action.id, payload: action.payload, download, ...recordAction(action) }, data, file });
      }, () => {
        if (attempt !== filePrompt.current || active !== owner.current) return;
        setError(localText('library:downloadError'));
        refresh.current();
      });
    } else if (action.confirmation) {
      const clear = action.id === 'clearVisits' || action.id === 'clearWebData';
      setConfirm({ action: clear ? { ...action, danger: true, label: localText('catalog:clear') } :
        action.danger ? action : { ...action, label: localText('workspace:confirm') }, data });
    } else return dispatch.current(action, data);
  };
  async function accept() {
    if (!confirm) return;
    const { action, data } = confirm;
    const file = action.download;
    setConfirm(undefined);
    if (action.copyAddress) {
      try { await navigator.clipboard.writeText(action.copyAddress); setError(''); }
      catch { setError(localText('workspace:copyFailed')); }
      return;
    }
    if (action.pageDownload) {
      if (!owner.current?.downloadTarget || action.pageDownload.tabId !== tabId) {
        setError(localText('workspace:pageChanged')); return;
      }
      try { await owner.current.downloadTarget(tabId, action.pageDownload.url); }
      catch { setError(localText('player:downloadFailed')); return; }
    }
    if (file) {
      try {
        const active = owner.current;
        if (!active) return;
        paused.current = file.operation !== 'delete';
        const selected = confirm.file;
        if (!selected || !snapshot || selected.profileId !== snapshot.activeProfileId || selected.id !== file.id
          || !snapshot.downloads.some(row => row.id === selected.id && row.profileId === selected.profileId &&
            row.status === 'completed' && row.fileName === selected.fileName && row.receivedBytes === selected.receivedBytes)) {
          throw Error('Download changed');
        }
        const handoff = await active.download(selected, file.operation);
        if (active !== owner.current) return;
        selected.signal.throwIfAborted();
        handoff?.signal.throwIfAborted();
        if (handoff?.kind === 'read') { onRead(handoff); return; }
        if (handoff?.kind === 'play') { onPlay(handoff.resume, handoff.signal); return; }
      } catch {
        paused.current = false;
        setError(file.operation === 'read' ? localText('library:readerError') : localText('library:downloadError'));
        refresh.current();
        return;
      }
    }
    dispatch.current(action, data);
  }
  async function leave() {
    setLeaving(true);
    const active = owner.current;
    owner.current = undefined;
    try { await active?.close(); }
    catch { setError(localText('workspace:actionFailed')); }
    finally { lifetime.current?.abort(); onLeave(); }
  }
  const chrome = ui?.chrome;
  const clearError = useCallback(() => setError(''), []);
  const starting = !snapshot && catalog.list().find(entry => entry.id === pluginId);
  useBackAction('workspace', !suspended && !leaving ? async input => {
    const active = owner.current;
    const state = !panel && tabId && active?.pageState && (await active.pageState(tabId) ?? activePage);
    if (active !== owner.current || paused.current) return;
    if (state && (state.fullscreen || state.controls || state.theater)) {
      try { await active?.pageBack(state); }
      catch { setError(localText('workspace:actionFailed')); }
      refresh.current();
      return;
    }
    // Esc cancels loading and mouse Back follows page history. Neither should
    // close a tab or leave the workspace when there is no history.
    if (chrome?.mode === 'browser' && (!panel || chrome.activeSheet === 'new' || chrome.activeSheet === 'settings') &&
        (input === 'keyboard' || input === 'pointer')) {
      const command = chrome.primaryActions.find(item => item.icon === (input === 'keyboard' ? 'stop' : 'back'));
      if (command && !command.disabled) await run(command);
      return;
    }
    if (chrome?.back) await run(chrome.back);
    else await leave();
  } : undefined);
  const panelActions = panel?.actions?.filter(action =>
    !chrome?.back || action.id !== chrome.back.id || action.label !== chrome.back.label);
  const records = chrome?.mode === 'browser' && isRecordSheet(chrome.activeSheet) ? chrome.activeSheet : undefined;
  const recordNavigation = useRecordReturn(snapshot, panel);
  const active = owner.current;
  const openFolder = active?.openDownloadFolder;
  const commands = panel?.scriptImport && tabId && snapshot && !tab?.sleeping && !suspended
    ? owner.current?.scriptCommands?.(snapshot.activeProfileId, tabId) : undefined;
  const panelBody = panel && (chrome?.activeSheet === 'privacy' && panel.removal ?
    <ClearBrowsingData panel={panel} key={snapshot?.activeProfileId} run={run} /> : chrome?.activeSheet === 'shields' && panel.filterLists ?
    <WorkspaceFilters panel={panel} run={run} /> : records && snapshot ?
    <BrowserRecords key={records + ':' + snapshot.activeProfileId} kind={records} snapshot={snapshot} panel={panel} run={run}
      openFolder={openFolder && ((profileId, id) => {
        if (profileId !== snapshot.activeProfileId) return;
        setError('');
        void openFolder(profileId, id).catch(() => {
          if (owner.current === active) setError(localText('library:downloadError'));
        });
      })}
      navigation={recordNavigation} /> : <>
    {!!commands?.length && <section className="script-commands">
      <h3>{localText('workspace:scriptCommands')}</h3>
      {commands.map(command => <button type="button" key={command.token} onClick={() => {
        if (!command.run()) { setError(localText('workspace:scriptCommandExpired')); refresh.current(); return; }
        if (chrome?.back) run(chrome.back);
      }}><bdi>{command.label}</bdi><bdi>{command.name}</bdi></button>)}
    </section>}
    {panel.scriptImport && owner.current?.importUserscript && snapshot && <ScriptImport {...panel.scriptImport}
      profile={snapshot.activeProfileId} load={owner.current.importUserscript} run={run} />}
    {panel.bookmarkImport && snapshot && <BookmarkTransfer key={snapshot.activeProfileId}
      snapshot={snapshot} action={panel.bookmarkImport} run={run} />}
    {chrome?.activeSheet === 'profiles' ? <div className="profile-actions">
      {panelActions?.map((item, index) => <button key={index} type="button" onClick={() => void run(item)} disabled={item.disabled}>
        <Icon name={item.payload?.ephemeral ? 'incognito' : item.payload?.name === 'permissions' ? 'lock' : 'trash'} size={18} />
        <span>{item.label}</span>{item.id === 'panel' && <Icon name="chevron-right" size={16} />}</button>)}
    </div> : !!panelActions?.length && <div className="workspace-actions"><Controls actions={panelActions} run={run} /></div>}
    {panel.forms?.map(form => <Fields key={form.key} form={form} run={run} snapshot={snapshot} />)}
    {['profiles', 'scripts', 'extensions'].includes(chrome?.activeSheet ?? '') ? <ManagementRows panel={panel} run={run} /> :
    panel.rows.map(row => <div key={row.key} className="workspace-row" style={{ paddingInlineStart: Math.min(row.depth ?? 0, 3) * 16 }}>
      <div><h3 title={row.title}>{row.title}</h3>{row.detail && <p title={row.detail}>{row.detail}</p>}</div>
      <Controls actions={row.actions} run={run} />
    </div>)}
    {!panel.rows.length && panel.empty && <p>{panel.empty}</p>}
  </>);
  const preferences = !!tabId && chrome?.preferences?.settingsId === tabId;
  const shaderProfile = !chrome && shaderTarget && tab ? owner.current?.playbackProfile(tab.profileId) : undefined;
  const videoSettings = owner.current?.shaderTarget && chrome && tab && <WorkspaceVideoShaderControls owner={owner.current}
    key={tab.profileId} tab={tab} suspended={suspended || leaving} open={preferences || shaderDrawer === tabId}
    embedded={preferences} close={() => openShaders(undefined)} />;
  return <main ref={workspace} className="workspace" data-page-fullscreen={fullscreen || undefined} hidden={suspended} inert={suspended} style={suspended ? { display: 'none' } : style}
    onPointerDownCapture={event => event.currentTarget.toggleAttribute('data-touch', event.pointerType === 'touch')}
    onKeyDownCapture={event => event.currentTarget.removeAttribute('data-touch')}
    onContextMenu={event => {
      if (chrome?.mode !== 'browser' || (event.target as Element).closest('input, textarea, [contenteditable=true]')) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.containsNode(event.target as Node, true)) event.preventDefault();
    }}>
    {starting ? <div className="space-bar" aria-busy={!error}>
      <WorkspaceHome title={pluginLabel(starting.manifest)} privateWindow={catalog.privateWindow}
        leave={() => { if (!leaving) void leave(); }} mobile={window.innerWidth < 640} />
      {!error && <span className="workspace-loading" role="status" aria-label={localText('library:loading')} />}
    </div> : snapshot && chrome ? <WorkspaceToolbar snapshot={snapshot} chrome={chrome} run={run} leave={leave}
      panelHeader={records && panel && <RecordTools key={records + ':' + snapshot.activeProfileId} panel={panel}
        actions={records === 'downloads' && !panel.rows.length ? [] : panelActions ?? []} run={run} />}
      panelBody={panelBody} error={error} clearError={clearError} suspended={suspended} viewport={viewport}
      pageTools={owner.current?.pageTools} invokeTool={owner.current?.pageTool} privateWindow={catalog.privateWindow}
      openShader={() => openShaders(tabId)} videoSettings={preferences ? videoSettings : undefined} /> :
      <>
        <header>
          <button className="workspace-exit" disabled={leaving} onClick={() => void leave()}>{localText('workspace:player')}</button>
          {ui && !question && <><Controls actions={ui.leading} run={run} />
            {ui.primary && <Fields key={ui.primary.key} form={ui.primary} run={run} />}</>}
        </header>
        {ui && <nav><Controls actions={ui.actions} run={run} /></nav>}
        {ui?.tools && <Fields key={ui.tools.key} form={ui.tools} run={run} />}
        {panel ? <section><h2>{panel.title}</h2>{panelBody}</section> :
          <div className="workspace-surface" aria-label={tab?.title || tab?.url} aria-busy={!!tab?.loading} ref={viewport} />}
      </>}
    {error && !chrome && <p role="alert">{error}</p>}
    {airspace.failed && <p role="alert">{localText('workspace:restoreFailed')} <button onClick={airspace.retry}>{localText('common:retry')}</button></p>}
    {tabId && activePage?.blocked && !panel && <button onClick={() => {
      void owner.current?.pageState?.(tabId, true).then(value => { if (value) setPage(value); });
    }}>{localText('workspace:continueMedia')}</button>}
    {certificate && tabId && <CertificatePrompt key={tabId + '/' + certificate.id} challenge={certificate}
      answer={async allow => {
        try { await owner.current?.decideCertificate?.(tabId, certificate.id, allow); }
        catch { setError(localText('workspace:actionFailed')); }
        finally { refresh.current(); }
      }} />}
    {question && !suspended && <Modal alert className="workspace-prompt" onCancel={() => question.answer(false)}
      title={question.prompt.install?.previous ? localText('workspace:scriptUpdate') :
        question.prompt.install ? localText('workspace:installScript') : localText('workspace:connectScript')}>
      <div className="script-review">
      {question.prompt.install?.previous && <p><bdi>{question.prompt.install.previous.name} {question.prompt.install.previous.version}</bdi> →</p>}
      <p><strong><bdi>{question.prompt.name} {question.prompt.install?.version}</bdi></strong> · <bdi>{question.prompt.profile}</bdi></p>
      {question.prompt.install && <>
        {question.prompt.install.sourceUrl && <p><bdi dir="ltr">{question.prompt.install.sourceUrl}</bdi></p>}
        <p>{localText('workspace:scriptWarning')}</p>
        <dl>
          <dt>{localText('workspace:pages')}</dt><dd><bdi>{question.prompt.install.matches.join(', ')}</bdi></dd>
          <dt>{localText('workspace:grants')}</dt><dd><bdi>{question.prompt.install.grants.join(', ') || localText('home:none')}</bdi></dd>
          <dt>{localText('workspace:destinations')}</dt><dd><bdi>{question.prompt.install.connect.join(', ') || localText('home:none')}</bdi></dd>
          {!!question.prompt.install.resources.length && <><dt>{localText('workspace:download')}</dt>
            <dd>{question.prompt.install.resources.map(url => <div key={url} dir="ltr">{url}</div>)}</dd></>}
        </dl>
        <details><summary>{localText('workspace:scriptSource')}<Icon name="down" size={16} /></summary><pre dir="ltr">{question.prompt.install.code}</pre></details>
      </>}
      {question.prompt.connection && <>
        <p>{localText('workspace:from', { origin: '\u2068' + question.prompt.connection.from + '\u2069' })}</p>
        <p>{localText('workspace:target', { method: question.prompt.connection.method, origin: '\u2068' + question.prompt.connection.to + '\u2069' })}</p>
        <p>{localText('workspace:scriptRequest')}</p>
      </>}
      </div>
      <div className="workspace-actions">
        <button className="secondary" autoFocus onClick={() => question.answer(false)}>{question.prompt.install ? localText('common:cancel') : localText('workspace:deny')}</button>
        <button className="primary" onClick={() => question.answer(true)}>{question.prompt.install?.previous ? localText('workspace:applyScriptUpdate')
          : question.prompt.install ? localText('workspace:install') : localText('workspace:allowSession')}</button>
      </div>
    </Modal>}
    {confirm && !question && <Confirmation className="workspace-confirm" title={confirm.action.confirmation ?? confirm.action.label} onCancel={() => setConfirm(undefined)}
      action={{ label: confirm.action.label, danger: confirm.action.danger, run: accept }}>
      {(confirm.action.copyAddress || confirm.action.pageDownload) &&
        <p dir="ltr" className="workspace-confirm-url">{confirm.action.copyAddress ?? confirm.action.pageDownload?.url}</p>}
      {confirm.file && <p><bdi>{confirm.file.fileName}</bdi></p>}
      {confirm.action.id === panel?.removal?.submit.id && <ul>
        {panel.rows.filter(row => {
          const kinds = confirm.action.payload?.kinds;
          return Array.isArray(kinds) && kinds.includes(row.key);
        }).map(row => <li key={row.key}>{row.title}<small>{row.detail}</small></li>)}
      </ul>}
    </Confirmation>}
    {!preferences && videoSettings}
    {shaderProfile && shaderTarget && tab && <VideoShaderControls expanded key={tabId} host={shaderProfile.host}
      target={shaderTarget} scope={tab.profileId} />}
  </main>;
}
