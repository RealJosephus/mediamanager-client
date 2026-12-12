import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { WorkspaceAction, WorkspaceForm, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import type { RegisteredPluginStatus } from '@mediamanager/host-core';
import type { ScriptPrompt, ScriptServices } from '@mediamanager/host-core/web-scripts';
import type { ActiveWorkspace, WorkspaceCatalog } from './native-workspace';
import { VideoShaderControls } from './video-shader-controls';
import './workspace.css';

type Execute = (action: WorkspaceAction, data?: Record<string, string>) => void;

function Controls({ actions, run }: { actions?: readonly WorkspaceAction[]; run: Execute }) {
  return actions?.map((action, index) => <button key={action.id + '-' + index} type="button" disabled={action.disabled}
    aria-pressed={action.pressed} onClick={() => run(action)}>{action.copyAddress ? 'Copy address' : action.download
      ? action.download.operation === 'play' ? 'Play in player' : 'Delete file' : action.label}</button>);
}

function Fields({ form, run }: { form: WorkspaceForm; run: Execute }) {
  const values = useRef<Record<string, string>>({});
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
    <button className="workspace-submit" disabled={form.submit.disabled} type="submit">{form.submit.label}</button>
  </form>;
}

export function WorkspaceMenu({ catalog, entries, disabled, open, onChange, onError }: {
  catalog: WorkspaceCatalog; entries: RegisteredPluginStatus[]; disabled: boolean; open(id: string): void;
  onChange(items: RegisteredPluginStatus[]): void; onError(reason: string): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (disabled || event.defaultPrevented || dialog.current?.open || event.key !== 'F6') return;
      const first = entries.find(entry => entry.enabled);
      if (first) { event.preventDefault(); open(first.id); }
    }
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, [entries, open, disabled]);
  return <>
    {entries.filter(item => item.enabled).map(item =>
      <button key={item.id} className="secondary workspace-entry" disabled={disabled} onClick={() => open(item.id)}>{item.name}</button>)}
    <button className="secondary workspace-entry" aria-haspopup="dialog" disabled={disabled}
      onClick={() => dialog.current?.showModal()}>Plugins</button>
    <dialog className="workspace-dialog" ref={dialog} aria-label="Workspace plugins">
      <h2>Workspace plugins</h2>
      {entries.map(item => <button type="button" role="switch" aria-checked={item.enabled} key={item.id}
        disabled={saving} onClick={async () => {
          setSaving(true);
          try { await catalog.enable(item.id, !item.enabled); onChange(catalog.list()); }
          catch (reason) { dialog.current?.close(); onError(String(reason)); }
          finally { setSaving(false); }
        }}>{item.name}<span>{item.enabled ? 'On' : 'Off'}</span></button>)}
      <button className="secondary" onClick={() => dialog.current?.close()}>Done</button>
    </dialog>
  </>;
}

export function WorkspaceStage({ catalog, pluginId, style, onLeave }: {
  catalog: WorkspaceCatalog; pluginId: string; style?: CSSProperties; onLeave(): void;
}) {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ action: WorkspaceAction; data?: Record<string, string> }>();
  const [leaving, setLeaving] = useState(false);
  const [prompts, setPrompts] = useState<{ prompt: ScriptPrompt; answer(value: boolean): void }[]>([]);
  const question = prompts[0];
  const viewport = useRef<HTMLDivElement>(null);
  const owner = useRef<ActiveWorkspace | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const dispatch = useRef<Execute>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    let timer: number | undefined;
    let pending = Promise.resolve();
    function enqueue(action?: WorkspaceAction, data?: Record<string, string>) {
      clearTimeout(timer);
      pending = pending.then(async () => {
        const active = owner.current;
        if (!active || signal.aborted) return;
        try {
          const next = action ? await active.session.executeAction(action.id, { ...action.payload, ...data })
            : await active.session.getSnapshot();
          if (!signal.aborted) {
            if (action) setError('');
            setSnapshot(next);
          }
        } catch (reason) {
          if (!signal.aborted) setError(String(reason));
        }
      });
      const scheduled = pending;
      void pending.then(() => {
        if (scheduled === pending && !signal.aborted) timer = window.setTimeout(() => enqueue(), 450);
      });
    }
    dispatch.current = enqueue;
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
    void catalog.open(pluginId, signal, authorize).then(active => {
      if (!signal.aborted) { owner.current = active; enqueue(); }
    }, reason => { if (!signal.aborted) setError(String(reason)); });
    return () => { controller.abort(); owner.current = undefined; clearTimeout(timer); };
  }, [catalog, pluginId]);
  const ui = snapshot?.controls;
  const panel = ui?.panel;
  const tabId = !panel && !confirm && !question && !leaving ? snapshot?.activeTabId : undefined;
  const tab = snapshot?.tabs.find(item => item.tabId === tabId);
  const shaderTarget = tabId && tab?.video?.target === 'webgpu-canvas' ? owner.current?.shaderTarget?.(tabId) : undefined;
  useLayoutEffect(() => {
    const surface = viewport.current;
    const present = owner.current?.present;
    if (!present) return;
    let active = true;
    const resize = () => {
      const rect = surface?.getBoundingClientRect();
      const px = (value: number) => Math.max(0, Math.round(value * window.devicePixelRatio));
      const bounds = rect && rect.width && rect.height ? {
        x: px(rect.x), y: px(rect.y), width: px(rect.width), height: px(rect.height),
      } : undefined;
      void present(bounds ? tabId : undefined, bounds).catch(reason => { if (active) setError(String(reason)); });
    };
    resize();
    const observer = new ResizeObserver(resize);
    if (surface) observer.observe(surface);
    window.addEventListener('resize', resize);
    return () => { active = false; observer.disconnect(); window.removeEventListener('resize', resize); };
  }, [tabId, !!ui?.tools, !!error, !!snapshot]);
  const run: Execute = (action, data) => {
    if (action.disabled) return;
    if (action.copyAddress) {
      try {
        const url = new URL(action.copyAddress);
        if (url.username || url.password || !['https:', 'http:'].includes(url.protocol) || url.href.length > 32768) {
          throw Error('Invalid address');
        }
        setConfirm({ action: { id: action.id, label: 'Copy address', copyAddress: url.href,
          confirmation: 'Copy this address to the clipboard? ' + url.href } });
      } catch { setError('Invalid address'); }
    } else if (action.download) {
      const confirmation = action.download.operation === 'delete'
        ? 'Permanently delete this downloaded file from the device?' : 'Leave this workspace and play the downloaded file?';
      setConfirm({ action: { ...action, confirmation }, data });
    } else if (action.confirmation) setConfirm({ action, data });
    else dispatch.current(action, data);
  };
  async function accept() {
    if (!confirm) return;
    const { action, data } = confirm;
    const file = action.download;
    setConfirm(undefined);
    if (action.copyAddress) {
      try { await navigator.clipboard.writeText(action.copyAddress); setError(''); }
      catch { setError('Could not write to the clipboard'); }
      return;
    }
    if (file) {
      try {
        const active = owner.current;
        if (!active) return;
        await active.download(file.profileId, file.id, file.operation);
        if (file.operation === 'play') {
          lifetime.current?.abort();
          onLeave();
          return;
        }
      } catch (reason) { setError(String(reason)); return; }
    }
    dispatch.current(action, data);
  }
  async function leave() {
    setLeaving(true);
    const active = owner.current;
    owner.current = undefined;
    try { await active?.close(); }
    catch (reason) { setError(String(reason)); }
    finally { lifetime.current?.abort(); onLeave(); }
  }
  return <main className="workspace" style={style} onKeyDown={event => {
    if (event.key === 'Escape' && question) question.answer(false);
    else if (event.key === 'Escape' && confirm) setConfirm(undefined);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      event.currentTarget.querySelector('input')?.select();
    }
  }}>
    <header>
      <button className="workspace-exit" disabled={leaving} onClick={() => void leave()}>Player</button>
      {ui && !question && <><Controls actions={ui.leading} run={run} />
        {ui.primary && <Fields key={ui.primary.key} form={ui.primary} run={run} />}</>}
    </header>
    {error && <p role="alert">{error}</p>}
    {question && <section className="workspace-prompt" role="alertdialog" aria-label="Script permission">
      <h2>{question.prompt.install ? 'Install a page script?' : 'Allow a script connection?'}</h2>
      <p><bdi>{question.prompt.name}</bdi> · <bdi>{question.prompt.profile}</bdi></p>
      {question.prompt.install && <>
        <p>This script can read and modify matching pages, including signed-in pages. Install only code you trust.</p>
        <p>Pages · {question.prompt.install.matches.join(', ')}</p>
        <p>Granted APIs · {question.prompt.install.grants.join(', ') || 'None'}</p>
        <p>Network destinations · {question.prompt.install.connect.join(', ') || 'None'}</p>
        {question.prompt.install.resources.map((url, index) => <p key={index}>Download · <bdi>{url}</bdi></p>)}
      </>}
      {question.prompt.connection && <>
        <p>From <bdi>{question.prompt.connection.from}</bdi></p>
        <p>{question.prompt.connection.method} to <bdi>{question.prompt.connection.to}</bdi></p>
        <p>Allow this script to send requests between these origins in this profile for this session?</p>
      </>}
      <div className="workspace-actions">
        <button autoFocus onClick={() => question.answer(false)}>Deny</button>
        <button onClick={() => question.answer(true)}>{question.prompt.install ? 'Install' : 'Allow for session'}</button>
      </div>
    </section>}
    {confirm ? <section role="alertdialog" aria-label="Confirm action">
      <h2>{confirm.action.confirmation}</h2>
      <button onClick={() => setConfirm(undefined)} autoFocus>Cancel</button>
      <button onClick={() => void accept()}>Confirm</button>
    </section> : <>
      {ui && <nav><Controls actions={ui.actions} run={run} /></nav>}
      {ui?.tools && <Fields key={ui.tools.key} form={ui.tools} run={run} />}
      {shaderTarget && <VideoShaderControls expanded key={tabId} host={owner.current?.host}
        target={shaderTarget} scope={pluginId + '-' + tab?.profileId} />}
      {panel ? <section>
        <h2>{panel.title}</h2>
        <div className="workspace-actions"><Controls actions={panel.actions} run={run} /></div>
        {panel.forms?.map(form => <Fields key={form.key} form={form} run={run} />)}
        {panel.rows.map(row => <div key={row.key} className="workspace-row" style={{ paddingInlineStart: Math.min(row.depth ?? 0, 10) * 16 }}>
          <div><h3 title={row.title}>{row.title}</h3>{row.detail && <p title={row.detail}>{row.detail}</p>}</div>
          <Controls actions={row.actions} run={run} />
        </div>)}
        {!panel.rows.length && panel.empty && <p>{panel.empty}</p>}
      </section> : <div className="workspace-surface" aria-label={tab?.title || tab?.url} aria-busy={!!tab?.loading} ref={viewport} />}
    </>}
  </main>;
}
