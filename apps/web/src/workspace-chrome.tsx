import { useBackAction } from '@mediamanager/app-state/back-stack';
import { isIconName } from '@mediamanager/design-tokens';
import { workspaceIconIds, type WorkspaceAction, type WorkspaceChrome, type WorkspaceForm,
  type WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Icon } from './icon';
import { Modal, useModal, usePullDown } from './modal';
import { visibleHeight } from './window-appearance';
import './workspace-chrome.css';

export type Execute = (action: WorkspaceAction, data?: Record<string, string>) => void | Promise<boolean>;

function Action({ item, run, text, label }: {
  item: WorkspaceAction; run: Execute; text?: boolean; label?: string;
}) {
  const name = label ?? item.label;
  const toggle = item.input === 'switch' || item.input === 'radio';
  const icon = item.icon && workspaceIconIds.includes(item.icon) && isIconName(item.icon) ? item.icon : undefined;
  return <button type="button" className="space-action" title={item.disabledReason || name} aria-label={name}
    data-emphasis={item.emphasis || undefined} data-danger={item.danger || undefined} aria-description={item.disabledReason} data-symbol={icon}
    role={toggle ? item.input : undefined} aria-checked={toggle ? item.pressed : undefined}
    aria-pressed={!toggle ? item.pressed : undefined} disabled={item.disabled} onClick={() => void run(item)}>
    {icon && <Icon name={icon} />}
    {item.badge !== undefined && <span className="space-badge" aria-hidden="true">{item.badge}</span>}
    {(text || !icon) && <span>{name}</span>}
    {text && item.disabledReason && <small>{item.disabledReason}</small>}
  </button>;
}

function useScreen() {
  const measure = () => ({ width: window.innerWidth, fine: matchMedia('(pointer: fine)').matches });
  const [size, set] = useState(measure);
  useEffect(() => {
    const media = matchMedia('(pointer: fine)');
    const update = () => set(measure());
    window.addEventListener('resize', update);
    media.addEventListener('change', update);
    return () => { window.removeEventListener('resize', update); media.removeEventListener('change', update); };
  }, []);
  return size;
}

export function Sheet({ title, children, close, full, suspended, error, guard }: {
  title: string; children: ReactNode; close(): void; full?: boolean; suspended: boolean; error?: string; guard?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const dirty = useRef(false), [discard, ask] = useState(false);
  const dismiss = () => guard && dirty.current ? ask(true) : close();
  const gesture = usePullDown(dismiss);
  useModal(ref, undefined, !suspended, 'drawer');
  useLayoutEffect(() => {
    const node = ref.current!, display = window.visualViewport;
    if (!suspended) {
      const field = node.querySelector<HTMLInputElement | HTMLTextAreaElement>('input[autofocus], textarea[autofocus], .address-editor input');
      field?.focus(); field?.select();
    }
    function resize() {
      const height = visibleHeight(window);
      node.dataset.sheet = String(window.innerWidth < 640 && !full);
      node.style.setProperty('--extent', height + 'px');
      node.style.top = (display?.offsetTop ?? 0) + 'px';
      node.style.bottom = Math.max(0, innerHeight - height - (display?.offsetTop ?? 0)) + 'px';
    }
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('host-insets-changed', resize);
    display?.addEventListener('resize', resize);
    display?.addEventListener('scroll', resize);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('host-insets-changed', resize);
      display?.removeEventListener('resize', resize);
      display?.removeEventListener('scroll', resize);
    };
  }, [full, suspended]);
  return <dialog ref={ref} aria-labelledby={id} aria-modal="true" className={'space-sheet' + (full ? ' full' : '')}
    {...gesture} onClickCapture={event => {
      if (guard && dirty.current && (event.target as Element).closest('[data-dismiss]')) {
        event.preventDefault(); event.stopPropagation(); ask(true);
      }
    }} onInput={() => { dirty.current = true; }}
    onCancel={event => { event.stopPropagation(); event.preventDefault(); dismiss(); }}
    onClick={event => {
      if (event.target !== ref.current) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
    }}>
    <header data-handle><h2 id={id}>{title}</h2><button aria-label="Close" onClick={dismiss}><Icon name="close" /></button></header>
    {error && <p role="alert">{error}</p>}
    <div data-scroll>{children}</div>
    {discard && <Modal alert title="Discard unsaved changes?" onCancel={() => ask(false)}>
      <button autoFocus onClick={() => ask(false)}>Continue editing</button><button onClick={close}>Discard</button>
    </Modal>}
  </dialog>;
}

function AddressEditor({ chrome, snapshot, form, run, done, start }: {
  chrome: WorkspaceChrome; snapshot: WorkspaceSnapshot; form: WorkspaceForm; run: Execute; done(): void; start?: boolean;
}) {
  const field = form.fields[0]!, meta = chrome.omnibox;
  const input = useRef<HTMLInputElement>(null);
  const [value, set] = useState(meta?.fullUrl ?? field.value ?? '');
  const [folder, selectFolder] = useState(''), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const query = value.trim().toLocaleLowerCase();
  const folders = [...new Set(snapshot.bookmarks.map(row => row.folder).filter((value): value is string => !!value))].sort();
  const matches = (entry: { title: string; url: string }) => !query ||
    (entry.title + ' ' + entry.url).toLocaleLowerCase().includes(query);
  const bookmarks = snapshot.bookmarks.filter(row => (!folder || folder === row.folder) && matches(row));
  const history = folder ? [] : snapshot.history.filter(matches);
  const label = meta ? 'Search or enter an address' : field.label;
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  const replace = (text: string) => {
    if (input.current) input.current.value = text;
    set(text); setFailed(false);
  };
  async function submit(text: string) {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      if (await run(form.submit, { [field.name]: text })) done();
      else input.current?.focus();
    } finally { setBusy(false); }
  }
  return <div className="address-editor">
    <form onSubmit={event => {
      event.preventDefault();
      void submit(String(new FormData(event.currentTarget).get(field.name) ?? ''));
    }} autoComplete="off">
      <input ref={input} name={field.name} autoFocus inputMode={matchMedia('(pointer: coarse)').matches ? meta ? 'url' : 'search' : undefined} type="text" enterKeyHint="go" dir={meta ? 'ltr' : 'auto'}
        defaultValue={meta?.fullUrl ?? field.value ?? ''} aria-label={label} placeholder={label} disabled={busy} data-address={!!meta}
        autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} required
        onInput={event => { set(event.currentTarget.value); setFailed(false); }} />
      <button type="button" aria-label="Clear" onClick={() => { replace(''); input.current?.focus(); }}><Icon name="close" /></button>
      <button className="workspace-submit" type="submit" disabled={busy}>{form.submit.label}</button>
    </form>
    <div className="address-options">
      {meta && <p role="status">Search with <strong>{meta.searchEngine}</strong></p>}
      <button type="button" disabled={busy} onClick={async () => {
        try {
          const text = await navigator.clipboard.readText();
          replace(text); await submit(text);
        } catch { setFailed(true); }
      }}>Paste and go</button>
    </div>
    {failed && <p role="alert">Could not read the clipboard. Paste into the input to continue.</p>}
    {meta && <div role="radiogroup" aria-label="Search engine" className="space-options">
      {meta.engines.map(action => <Action key={action.label} item={action} text run={run} />)}
    </div>}
    {folders.length > 0 && <div className="space-options" aria-label="Bookmark folders">
      {['', ...folders].map(name => <button key={name} aria-pressed={folder === name}
        onClick={() => selectFolder(name)}>{name || 'All folders'}</button>)}
    </div>}
    {([['Bookmarks', bookmarks, 'bookmark'], ['History', history, 'history']] as const).map(([title, items, icon]) =>
      items.length ? <div key={title} className="address-matches"><h3>{title}</h3>
        {items.map(row => <button key={row.id} type="button" onClick={() => { replace(row.url); void submit(row.url); }}>
          <Icon name={icon} /><span><bdi>{row.title}</bdi><small dir="ltr">{row.url}</small></span>
        </button>)}
      </div> : null)}
    {start && !bookmarks.length && !history.length && <p className="address-hint">Enter a web address or search term above.</p>}
  </div>;
}

function FindBar({ chrome, form, run }: { chrome: WorkspaceChrome; form: WorkspaceForm; run: Execute }) {
  const bar = chrome.findBar!, field = form.fields[0]!, input = useRef<HTMLInputElement>(null);
  const [query, set] = useState(bar.query);
  const result = bar.result?.query === query ? bar.result : undefined;
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  const status = result?.total !== undefined ? result.current !== undefined ? result.current + ' / ' + result.total :
    result.total + (result.total === 1 ? ' match' : ' matches') : result?.found === undefined ? '' : result.found ? 'Match found' : 'No matches';
  function find(previous: boolean) {
    if (query.trim()) void run(previous ? { ...bar.previous, disabled: false } : form.submit, { [field.name]: query });
  }
  return <form className="space-find" onSubmit={event => { event.preventDefault(); find(false); }}>
    <Icon name="find" />
    <input required ref={input} maxLength={4096} aria-label={field.label} placeholder={field.label} value={query} autoComplete="off"
      onChange={event => {
        const value = event.currentTarget.value;
        set(value);
        if (!value) void run(form.submit, { [field.name]: '' });
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); find(true); }
      }} />
    <span role="status">{status}</span>
    <button type="button" disabled={!query.trim()} aria-label={bar.previous.label} onClick={() => find(true)}><Icon name="down" /></button>
    <button type="submit" disabled={!query.trim()} aria-label={form.submit.label}><Icon name="down" /></button>
    <Action item={bar.close} run={run} />
  </form>;
}

export function WorkspaceToolbar({ snapshot, chrome, run, leave, panelBody, error, suspended, openShader, viewport }: {
  snapshot: WorkspaceSnapshot; chrome: WorkspaceChrome; run: Execute; leave(): void; panelBody?: ReactNode; error?: string;
  suspended: boolean; openShader(): void; viewport: RefObject<HTMLDivElement | null>;
}) {
  const ui = snapshot.controls!, meta = chrome.omnibox;
  const [overlay, show] = useState<'more' | 'address'>();
  const [strip, toggleStrip] = useState(false);
  const { width, fine } = useScreen();
  const bar = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(width);
  const desktop = width >= 1024, mobile = width < 640;
  const tree = desktop && fine && strip && chrome.tabs;
  const isBrowser = chrome.mode === 'browser';
  const page = snapshot.tabs.find(item => item.tabId === snapshot.activeTabId);
  const start = isBrowser && chrome.activeSheet === 'new';
  const recovery = chrome.activeSheet === 'recovery';
  const manage = ui.panel && !start && !recovery;
  const address = () => {
    if (!ui.primary || manage) return;
    if (start || overlay === 'address') {
      const field = document.querySelector<HTMLInputElement>('.address-editor input');
      field?.focus(); field?.select();
    } else show('address');
  };
  useLayoutEffect(() => {
    const node = bar.current!;
    const observer = new ResizeObserver(() => setAvailable(node.clientWidth));
    observer.observe(node);
    setAvailable(node.clientWidth);
    return () => observer.disconnect();
  }, []);
  const closePanel = () => { if (chrome.back) void run(chrome.back); else leave(); };
  const action: Execute = (item, data) => {
    show(undefined);
    if (item.id === chrome.mediaAccessory?.action.id) { openShader(); return; }
    return run(item, data);
  };
  const buttons = chrome.primaryActions;
  const forward = buttons.find(item => item.icon === 'forward');
  const collapsed = buttons.filter(item => {
    if (item.icon === 'tabs') return available < 264;
    if (item.icon === 'forward') return available < 360;
    if (item.icon === 'reload' || item.icon === 'stop') return available < 312;
    return false;
  });
  const primary = buttons.filter(item => !collapsed.includes(item));
  const tabButton = primary.find(item => item.icon === 'tabs');
  const secondary = desktop && available > 780;
  const openHome = <button className="space-home" type="button" aria-label="Return to media center" title="Return to media center"
    onClick={leave}><Icon name="home" /></button>;
  useEffect(() => {
    if (suspended) return;
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey ||
          document.querySelector('dialog[open]:not(.space-sheet)')) return;
      const key = event.key.toLowerCase(), mod = event.metaKey || event.ctrlKey;
      const editing = event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]');
      if (meta && !manage && !event.altKey && (key === 'f6' || mod && key === 'l')) {
        event.preventDefault(); address();
      } else if (mod && !event.altKey && key === 'f' && chrome.find && !overlay && !manage) {
        event.preventDefault();
        if (chrome.findBar?.open) document.querySelector<HTMLInputElement>('.space-find input')?.select();
        else void run(chrome.find);
      } else if (event.altKey && !mod && !editing && !overlay && !manage) {
        if (key === 'arrowleft') { event.preventDefault(); closePanel(); }
        if (key === 'arrowright' && forward && !forward.disabled) { event.preventDefault(); void run(forward); }
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });
  useBackAction('drawer', !suspended && overlay === undefined && chrome.findBar?.open ? () => { void run(chrome.findBar!.close); } : undefined);
  const editor = ui.primary?.fields[0] && <AddressEditor key={ui.primary.key} chrome={chrome} snapshot={snapshot}
    form={ui.primary} run={run} done={() => show(undefined)} start={start} />;
  return <>
    {tree && <div className="tree-line">
      {openHome}
      <div className="tree-tabs" role="group" aria-label="Open tabs">
        {tree.map(item => <div key={item.tabId} data-state={item.status} data-selected={item.tabId === snapshot.activeTabId}>
          <button title={item.label} aria-current={item.tabId === snapshot.activeTabId ? 'page' : undefined}
            style={{ paddingInlineStart: 8 + Math.min(item.depth, 3) * 16 }}
            onClick={() => void action(item.select)}>{item.depth > 3 && 'L' + (item.depth + 1) + ' '}<bdi>{item.label}</bdi></button>
          <Action item={item.close} label={item.close.label + ' ' + item.label} run={action} />
        </div>)}
      </div>
      {chrome.newTab && <Action item={chrome.newTab} run={action} />}
      {chrome.profile && <Action item={chrome.profile} run={action} />}
    </div>}
    <div ref={bar} className="space-bar" role="toolbar" aria-label={chrome.title} data-mode={chrome.mode} data-loading={!!page?.loading}>
      {!mobile && !tree && openHome}
      {primary.filter(item => item !== tabButton && item.icon !== 'shader').map((item, index) =>
        mobile && item.icon === 'back' && item.disabled && !chrome.back ? <span key={index}>{openHome}</span> :
          <Action key={index} item={item.icon === 'back' && item.disabled && chrome.back ?
            { ...chrome.back, label: item.label, icon: 'back' } : item} run={action} />)}
      {ui.primary && <button className="address-capsule" type="button" title={meta?.fullUrl || chrome.title}
        aria-label={meta ? 'Edit address' : ui.primary.fields[0]?.label} onClick={address} disabled={!!manage}>
        <Icon size={16} name={meta?.security === 'https' ? 'lock' : meta?.security === 'http' ? 'warning' : 'search'} />
        <bdi dir={meta ? 'ltr' : 'auto'}>{meta ? (desktop ? meta.fullUrl : meta.displayHost) || 'Search or enter an address' : chrome.title}</bdi>
      </button>}
      {secondary && chrome.bookmark && <Action item={chrome.bookmark} run={action} />}
      {secondary && chrome.siteActions?.map(item => <Action key={item.id} item={item} run={action} />)}
      {tabButton && <Action item={tabButton} run={action} />}
      {chrome.mediaAccessory && (!isBrowser || secondary) && <Action item={chrome.mediaAccessory.action} run={action} />}
      <button type="button" aria-label="More" aria-haspopup="dialog" className="space-more" onClick={() => show('more')}>
        <Icon name="more" />{!tabButton && !!snapshot.tabs.length && isBrowser && <span className="space-badge">{snapshot.tabs.length}</span>}
      </button>
    </div>
    {chrome.findBar?.open && ui.tools && <FindBar chrome={chrome} form={ui.tools} run={run} key={ui.tools.key} />}
    {start ? <div className="space-start"><h1>{ui.panel?.title}</h1>{editor}</div> :
      recovery ? <div className="space-start recovery"><h2>{ui.panel?.title}</h2>{panelBody}</div> :
        <div className="workspace-surface" aria-label={page?.title || page?.url} aria-busy={!!page?.loading} ref={viewport} />}
    {overlay === 'address' && !start && <Sheet title={meta ? 'Address and search' : chrome.title} full close={() => show(undefined)}
      suspended={suspended} error={error}>{editor}</Sheet>}
    {overlay === 'more' && <Sheet title={meta?.displayHost || chrome.title} close={() => show(undefined)} suspended={suspended}>
      {chrome.siteActions?.length ? <div className="space-options">
        {chrome.siteActions.map(item => <Action key={item.id} item={item} run={action} text />)}
      </div> : null}
      {collapsed.length > 0 && <div className="space-options">{collapsed.map(item => <Action key={item.id} item={item} run={action} text />)}</div>}
      {chrome.overflowSections.filter(group => group.actions.length).map(group => <section key={group.label}>
        <h3>{group.label}</h3>
        <div className="space-grid">{group.actions.map((item, index) => <Action key={index} item={item} text run={action} />)}</div>
      </section>)}
      <div className="space-options">
        {desktop && fine && chrome.tabs && <button aria-pressed={strip} onClick={() => { toggleStrip(!strip); show(undefined); }}>
          <Icon name="tabs" />Show tab strip</button>}
        <button onClick={leave}><Icon name="home" />Return to media center</button>
      </div>
    </Sheet>}
    {manage && ui.panel && <Sheet key={chrome.activeSheet} title={ui.panel.title} suspended={suspended} error={error}
      guard={chrome.activeSheet === 'script-editor' || chrome.activeSheet === 'bookmark-editor'} close={closePanel}>{panelBody}</Sheet>}
  </>;
}
