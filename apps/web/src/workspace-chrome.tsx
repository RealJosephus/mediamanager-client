import { message as localText } from '@mediamanager/i18n';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { isIconName } from '@mediamanager/design-tokens';
import { matchesBrowserRecord, workspaceIconIds, type WorkspaceAction, type WorkspaceChrome, type WorkspaceForm,
  type WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { FolioSymbol } from './brand';
import { Icon } from './icon';
import { SearchClear, useSearchPlaceholder } from './search-field';
import { ChoiceMenu, followMenuPointer, menuButton, moveMenuFocus, useMenuFocus, type MenuFocus } from './selection-controls';
import { anchorPanel, observeMenuScroll, observePanelSize } from './anchored-panel';
import { BrowserSettings } from './browser-settings';
import { BrowserTabs, RecentlyClosedTabs } from './browser-tabs';
import { BrowserFilter, browserLink, isRecordSheet, linkActions, RecordMenu, useRecordFocus } from './browser-records';
import { BookmarkFolders, bookmarkFolderNames, BrowserLocation, BrowserRecordLabel } from './browser-address';
import { PageScreenshot } from './page-screenshot';
import { useWindowCaption } from './window-caption';
import { compactHeight, observeViewport, visibleHeight } from './window-appearance';
import { useShellActions } from './shell-bar';
import type { ActiveWorkspace } from './native-workspace';
import { DiscardChanges, fitDialog, Modal, useModal } from './modal';
import './workspace-chrome.css';

export type Execute = (action: WorkspaceAction, data?: Record<string, string>) => void | Promise<boolean>;

// Bundled provider marks from Mozilla's search-config-icons. Never fetch favicons for typed addresses.
const searchIcons = new Map([
  ['DuckDuckGo', new URL('./search-icons/ddg.svg', import.meta.url).href],
  ['Google', new URL('./search-icons/google.ico', import.meta.url).href],
  ['Bing', new URL('./search-icons/bing.ico', import.meta.url).href],
]);
function engineIcon(engine: string) {
  const src = searchIcons.get(engine);
  return src ? <img alt="" width={20} height={20} src={src} draggable={false} /> : <Icon name="search" size={18} />;
}

function Action({ item, run, text, label, trigger, expanded }: {
  item: WorkspaceAction; run: Execute; text?: boolean; label?: string; trigger?: RefObject<HTMLButtonElement | null>; expanded?: boolean;
}) {
  const name = label ?? item.label;
  const toggle = item.input === 'switch' || item.input === 'radio';
  const icon = item.icon && workspaceIconIds.includes(item.icon) && isIconName(item.icon) ? item.icon : undefined;
  const progress = icon === 'download' && item.badge ? localText('library:downloading') + ' (' + item.badge + ')' : undefined;
  return <button ref={trigger} type="button" className="space-action" title={item.disabledReason || progress || name} aria-label={name}
    aria-haspopup={trigger ? 'dialog' : undefined} aria-expanded={expanded}
    data-emphasis={item.emphasis || undefined} data-danger={item.danger || undefined} aria-description={item.disabledReason ?? progress} data-symbol={icon}
    role={toggle ? item.input : undefined} aria-checked={toggle ? item.pressed : undefined}
    aria-pressed={!toggle ? item.pressed : undefined} disabled={item.disabled} onClick={event => {
      if (trigger) event.currentTarget.focus({ preventScroll: true });
      void run(item);
    }}>
    {icon && (icon !== 'tabs' || item.badge === undefined) && <Icon name={icon} />}
    {item.badge !== undefined && <span className="space-badge" aria-hidden="true">{item.badge}</span>}
    {(text || !icon) && <span>{name}</span>}
    {text && item.shortcut && <kbd aria-hidden="true" dir="ltr">{navigator.platform.startsWith('Mac')
      ? item.shortcut.replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥') : item.shortcut}</kbd>}
    {text && item.input === 'switch' && <span className="switch-track" aria-hidden="true" />}
    {text && item.disabledReason && <small>{item.disabledReason}</small>}
  </button>;
}

export function Sheet({ title, children, close, suspended, error, guard, anchor, hideHeader, headerAction, footer, back, menuFocus, placement }: {
  title: string; children: ReactNode; close(): void; suspended: boolean; error?: string; guard?: boolean;
  anchor?: RefObject<HTMLElement | null>;
  hideHeader?: boolean;
  headerAction?: ReactNode;
  footer?: ReactNode;
  back?: boolean;
  menuFocus?: MenuFocus;
  placement?: 'compact' | 'tabs' | 'toolbar';
}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const dirty = useRef(false), [discard, ask] = useState(false);
  const [centerEditor, setCenterEditor] = useState(false);
  const dismiss = () => (guard && dirty.current) || ref.current?.querySelector('.filter-settings[data-edited]') ? ask(true) : close();
  useModal(ref, anchor, !suspended, 'drawer');
  const hasFooter = !!footer;
  useLayoutEffect(() => {
    const node = ref.current!;
    if (!suspended) {
      const field = node.querySelector<HTMLInputElement | HTMLTextAreaElement>('input[autofocus], textarea[autofocus], .address-editor input, .bookmark-editor input, .browser-filter input');
      const touch = matchMedia('(pointer: coarse)').matches && !document.documentElement.hasAttribute('data-gamepad');
      if (field && (!field.closest('.browser-filter') || !touch)) {
        field.focus(); field.select();
      } else if (touch && node.querySelector(':scope > header > button:focus')) {
        node.focus({ preventScroll: true });
      }
    }
  }, [suspended]);
  // An editor needs room for a field, its feedback and the actions, even above a software keyboard.
  useLayoutEffect(() => {
    if (guard && anchor) return observeViewport(window, () => setCenterEditor(visibleHeight(window) < compactHeight));
  }, [guard, anchor]);
  // The tabs and navigation rows reuse the same refs, but mount different buttons.
  useLayoutEffect(() => {
    const node = ref.current!;
    if (anchor?.current?.isConnected && placement !== 'compact' && !centerEditor && !suspended) {
      node.dataset.anchored = 'true';
      node.dataset.sheet = 'false';
      node.style.removeProperty('bottom');
      node.removeAttribute('data-short');
      const release = anchorPanel(node, anchor.current, {
        width: 368, align: anchor.current.closest('.mm-brand-capsule') ? 'start' : 'end', height: 684,
        // Keep room for the header, one complete record and the pinned commands.
        minAnchoredHeight: hasFooter ? 156 : undefined,
      });
      return () => { release(); delete node.dataset.anchored; };
    }
    return fitDialog(node, 640);
  }, [suspended, anchor, placement, centerEditor, hasFooter]);
  // Changing toolbar anchors can reset the scroll position even at the same final size.
  useLayoutEffect(() => {
    if (!hasFooter || suspended) return;
    const list = ref.current?.querySelector<HTMLElement>(':scope > [data-scroll]');
    if (list) return observeMenuScroll(list);
  }, [hasFooter, suspended, anchor, placement]);
  useMenuFocus(ref, suspended ? undefined : menuFocus);
  return <dialog ref={ref} aria-labelledby={hideHeader ? undefined : id} aria-label={hideHeader ? title : undefined}
    aria-modal="true" className="space-sheet"
    onKeyDown={moveMenuFocus} onPointerMove={followMenuPointer}
    data-address-editor={hideHeader || undefined} onClickCapture={event => {
      if (guard && dirty.current && (event.target as Element).closest('[data-dismiss]')) {
        event.preventDefault(); event.stopPropagation(); ask(true);
      }
    }} onInput={event => {
      const form = (event.target as Element).closest('.bookmark-editor');
      dirty.current = !form || [...form.querySelectorAll('input')].some(field => field.value !== field.defaultValue);
    }}
    onCancel={event => { event.stopPropagation(); event.preventDefault(); dismiss(); }}
    onClick={event => {
      if (event.target !== ref.current) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
    }}>
    {!hideHeader && <div className="choice-handle" data-handle="" aria-hidden="true" />}
    {!hideHeader && <header data-handle>
      {(guard || back) && <button type="button" aria-label={localText('library:guideBack')} onClick={dismiss}><Icon name="back" /></button>}
      <h2 id={id}>{title}</h2>
      {headerAction}
    </header>}
    {error && <p role="alert">{error}</p>}
    <div data-scroll>{children}</div>
    {footer && <div className="space-grid space-footer">{footer}</div>}
    {discard && <DiscardChanges onCancel={() => ask(false)} discard={close} />}
  </dialog>;
}

type TabDrafts = Map<string, { value: string; start: number; end: number }>;

function rememberDraft(drafts: TabDrafts | undefined, id: string | undefined, node: HTMLInputElement) {
  if (!drafts || !id) return;
  if (node.value) drafts.set(id, { value: node.value, start: node.selectionStart ?? 0, end: node.selectionEnd ?? 0 });
  else drafts.delete(id);
}

function selectAddress(input: HTMLInputElement) {
  input.select();
  // WebKit scrolls to the end of the selected URL after the first focused frame.
  if (input.dir === 'ltr') requestAnimationFrame(() => requestAnimationFrame(() => {
    if (input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length) {
      input.scrollLeft = 0;
    }
  }));
}

function addressShortcut(event: KeyboardEvent) {
  const mod = event.ctrlKey || event.metaKey;
  return !event.shiftKey && (event.altKey ? !mod && event.key.toLowerCase() === 'd'
    : mod ? event.key.toLowerCase() === 'l' : event.key === 'F6');
}

function AddressEditor({ chrome, snapshot, form, run, done, inline, error, clearError, drafts, privateNotice, startPage, mobile }: {
  chrome: WorkspaceChrome; snapshot: WorkspaceSnapshot; form: WorkspaceForm; run: Execute; done(): void; inline?: boolean; error?: string;
  clearError(): void;
  drafts?: TabDrafts; privateNotice?: boolean; startPage?: HTMLElement | null; mobile: boolean;
}) {
  const field = form.fields[0]!, meta = chrome.omnibox;
  const input = useRef<HTMLInputElement>(null), list = useId();
  const suggestions = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<string>();
  const tabId = snapshot.activeTabId;
  const [draft] = useState(() => tabId ? drafts?.get(tabId) : undefined);
  const [value, set] = useState(draft?.value ?? meta?.fullUrl ?? field.value ?? '');
  const [selectedFolder, selectFolder] = useState(''), [busy, setBusy] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const query = value.trim();
  const prefs = chrome.preferences;
  const start = !!chrome.startPage && (!query || dismissed);
  const suggest = prefs?.suggestions !== false && (!query || value !== meta?.fullUrl);
  const showBookmarks = start ? prefs?.newTabBookmarks !== false : suggest;
  const showHistory = start ? prefs?.newTabHistory !== false : suggest;
  const folders = start && showBookmarks ? bookmarkFolderNames(snapshot) : [];
  const folder = folders.includes(selectedFolder) ? selectedFolder : '';
  const matches = (entry: { title: string; url: string }) => start || matchesBrowserRecord(entry, query);
  const bookmarks = showBookmarks ? snapshot.bookmarks.filter(row => (!folder || folder === row.folder) && matches(row)) : [];
  const seen = new Set(bookmarks.map(row => row.url));
  const history = !showHistory || folder && showBookmarks ? [] : snapshot.history.filter(row => {
    if (seen.has(row.url) || !matches(row)) return false;
    seen.add(row.url);
    return true;
  });
  const results = [...bookmarks, ...history];
  const active = highlight === undefined ? -1 : results.findIndex(row => row.id === highlight);
  const label = meta ? localText('workspace:address') : field.label;
  const hint = localText(meta ? 'workspace:addressHint' : 'workspace:siteSearch');
  useSearchPlaceholder(input, hint, meta ? 'URL' : undefined);
  const undo = !chrome.activeSheet || chrome.activeSheet === 'new' ? chrome.bookmarkUndo ?? chrome.historyUndo : undefined;
  const landing = start || !!drafts && !results.length && !error && !undo;
  const shortcuts = landing ? chrome.startPage?.shortcuts : undefined;
  const records = useRecordFocus(results.map(row => row.id), index => document.getElementById(list + '-' + index),
    () => input.current, undo, run);
  const showResults = !!(shortcuts?.length || privateNotice && landing || error || folders.length || results.length || records.notice);
  // Keep the input in the toolbar. On phones the list needs the full page width even while typing.
  const destination = landing || mobile ? startPage : undefined;
  const showActions = !mobile || !dismissed;
  useLayoutEffect(() => {
    const node = input.current!;
    // Arrow keys belong to the tab strip even when a new tab page mounts.
    if (!drafts || !document.activeElement?.matches('.browser-tabs [role=tab][aria-selected=true]:focus-visible')) {
      node.focus({ preventScroll: true });
    }
    if (draft) node.setSelectionRange(draft.start, draft.end);
    else if (node.value) selectAddress(node);
  }, [drafts, draft, tabId]);
  useEffect(() => {
    if (!inline || drafts && (start || busy)) return;
    // Wait until a tap lands before bringing back the buttons next to a narrow address field.
    const pointer = mobile && drafts ? 'click' : 'pointerdown';
    const outside = (event: Event) => {
      if (!(event.target instanceof Element) || event.target.closest('.address-editor.inline')) return;
      if (event.target.closest('.space-start .address-suggestions') && !event.target.matches('.address-scroll, .address-suggestions')) return;
      if (mobile && event.type === 'focusin' && event.target.closest('.space-bar')) return;
      if (!drafts) return done();
      setHighlight(undefined);
      dismiss(true);
      if (error) clearError();
    };
    document.addEventListener(pointer, outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener(pointer, outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [inline, drafts, start, mobile, busy, error, clearError, done]);
  useLayoutEffect(() => {
    const panel = suggestions.current?.parentElement;
    const trigger = input.current?.closest<HTMLElement>('.address-field');
    if (!inline || destination || !panel || !trigger) return;
    return anchorPanel(panel, trigger, { width: field => Math.max(400, field.offsetWidth), height: 500, align: 'start' });
  }, [inline, destination, showResults]);
  useLayoutEffect(() => { if (suggestions.current) suggestions.current.scrollTop = 0; }, [query, folder, start]);
  useLayoutEffect(() => {
    const node = suggestions.current;
    if (!node) return;
    function reveal() {
      const current = active >= 0 ? document.getElementById(list + '-' + active) : node?.querySelector(':focus');
      current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    reveal();
    return observePanelSize(reveal, node);
  }, [active, list, showResults, destination]);
  const update = (node: HTMLInputElement) => {
    if (error) clearError();
    rememberDraft(drafts, tabId, node);
    set(node.value); setHighlight(undefined); dismiss(false);
  };
  const replace = (text: string) => {
    if (!input.current) return;
    input.current.value = text;
    update(input.current);
  };
  function chooseEngine(name: string) {
    const item = meta?.engines.find(action => action.label === name);
    if (!item || item.disabled) return;
    const field = input.current;
    const start = field?.selectionStart, end = field?.selectionEnd;
    if (!item.pressed) void run(item);
    requestAnimationFrame(() => {
      if (!field?.isConnected) return;
      field.focus({ preventScroll: true });
      if (start != null && end != null) field.setSelectionRange(start, end);
    });
  }
  async function submit(text: string, newTab = false) {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      const action = newTab ? { ...form.submit, payload: { ...form.submit.payload, newTab } } : form.submit;
      if (await run(action, { [field.name]: text })) done();
      else input.current?.focus();
    } finally { setBusy(false); }
  }
  const editor = <>
    <form onSubmit={event => {
      event.preventDefault();
      void submit(results[active]?.url ?? String(new FormData(event.currentTarget).get(field.name) ?? ''));
    }} autoComplete="off">
      {!chrome.startPage && !inline && <button className="address-back" type="button" onClick={done}
        aria-label={localText('library:guideBack')}><Icon name="back" /></button>}
      <div className="address-field">
      {meta?.engines.length ? <ChoiceMenu className="address-engine" hideLabel iconOnly label={localText('workspace:engine')}
        value={meta.searchEngine} renderIcon={engineIcon} disabled={busy}
        choices={meta.engines.map(item => ({ label: item.label, value: item.label, disabled: item.disabled }))}
        onChange={chooseEngine} /> : <Icon name="search" size={18} />}
      <input ref={input} name={field.name} inputMode={matchMedia('(pointer: coarse)').matches ? meta ? 'url' : 'search' : undefined} type="text" enterKeyHint={meta ? 'go' : 'search'}
        dir={!value ? undefined : value === meta?.fullUrl ? 'ltr' : 'auto'}
        defaultValue={draft?.value ?? meta?.fullUrl ?? field.value ?? ''} aria-label={label} placeholder={hint} readOnly={busy} data-address={!!meta}
        autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} required
        aria-controls={results.length ? list : undefined} aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? list + '-' + active : undefined}
        onFocus={() => { dismiss(false); setHighlight(undefined); }}
        // Closing a modal during unmount can briefly restore a collapsed selection.
        onSelect={event => rememberDraft(drafts, tabId, event.currentTarget)}
        onBlur={event => rememberDraft(drafts, tabId, event.currentTarget)}
        onPointerDown={() => setHighlight(undefined)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          // Editing the typed text hands Enter back to the field, even when the value hasn't changed.
          const mod = event.metaKey || event.ctrlKey;
          if (highlight && (addressShortcut(event.nativeEvent) || mod && event.key.toLowerCase() === 'a' ||
              ['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key))) setHighlight(undefined);
          if (mod) return;
          if (event.altKey) {
            if (event.key === 'Enter' && !event.shiftKey && chrome.mode === 'browser') {
              event.preventDefault(); event.stopPropagation();
              if (!event.repeat) void submit(results[active]?.url ?? event.currentTarget.value, true);
            }
            return;
          }
          if (event.shiftKey) {
            const visit = history[active - bookmarks.length];
            if (event.key === 'Delete' && visit) {
              event.preventDefault(); event.stopPropagation();
              if (!event.repeat) {
                setHighlight(results[active + 1]?.id ?? results[active - 1]?.id);
                void records.execute({ id: 'removeVisit', label: chrome.linkMenu?.removeHistory ?? label, payload: { id: visit.id, suggestion: true } });
              }
            }
            return;
          }
          if (event.key === 'Escape' && (active >= 0 || drafts && value)) {
            event.preventDefault(); event.stopPropagation();
            if (active >= 0) setHighlight(undefined);
            else replace('');
            return;
          }
          if (!results.length || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'ArrowDown' ? active + 1 : active < 0 ? results.length - 1 : active - 1;
          setHighlight(results[next]?.id);
        }}
        onInput={event => update(event.currentTarget)} />
      {showActions && value && <SearchClear disabled={busy} clear={() => { replace(''); input.current?.focus(); }} />}
      {showActions && !!value.trim() && (!meta || value !== meta.fullUrl || active >= 0) && <button className="workspace-submit" aria-label={form.submit.label} title={form.submit.label} type="submit" disabled={busy}>
        <Icon name="forward" size={19} /></button>}
      </div>
    </form>
    {meta && <span className="sr-only" role="status">{localText('workspace:searchWith', { engine: meta.searchEngine })}</span>}
  </>;
  const matchesPanel = showResults && <div className="address-suggestions">
    <div className="address-scroll" ref={suggestions}>
    {!!shortcuts?.length && <div className="address-shortcuts">
      {shortcuts.map(item => <Action key={item.icon} item={item} run={run} text />)}
    </div>}
    {error && <p role="alert">{error}</p>}
    {folders.length > 0 && <div className="address-bookmarks">
      <h3>{localText('workspace:bookmarks')}</h3>
      <BookmarkFolders labels={[localText('workspace:allFolders'), ...folders]} selected={folders.indexOf(folder) + 1}
        select={index => { setHighlight(undefined); selectFolder(folders[index - 1] ?? ''); }} />
    </div>}
    {!!results.length && <div role="listbox" id={list} aria-label={label}>
    {([[localText('workspace:bookmarks'), bookmarks, 'bookmark'], [localText('workspace:history'), history, 'history']] as const).map(([title, items, icon]) =>
      items.length ? <div key={title} role="group" aria-label={title} className="address-matches">
        {!(icon === 'bookmark' && folders.length) && <h3>{title}</h3>}
        {items.map((row, i) => {
          const index = icon === 'bookmark' ? i : bookmarks.length + i;
          const actions = linkActions(snapshot, row.url, icon === 'bookmark' ? row.id : undefined, icon === 'history' ? row.id : undefined);
          return <RecordMenu key={row.id} className="address-result" name={row.title} url={row.url} actions={actions} run={records.execute}
            swipe={chrome.linkMenu?.delete}
            onFocus={() => { setHighlight(undefined); records.remember(row.id, index); }}>
            <button id={list + '-' + index} title={row.title + '\n' + row.url}
              role="option" aria-selected={highlight === row.id} aria-description={row.url} type="button"
              {...browserLink(actions, run, () => { replace(row.url); void submit(row.url); })}>
              <Icon name={icon} /><BrowserRecordLabel name={row.title} url={row.url} />
            </button>
          </RecordMenu>;
        })}
      </div> : null)}
    </div>}
    {privateNotice && landing && <p className="private-notice">{localText('workspace:privateNotice')}</p>}
    </div>
    {records.notice}
  </div>;
  return <div className={'address-editor' + (inline ? ' inline' : '')} data-occludes-page={inline && !drafts || undefined}>
    {editor}
    {destination ? createPortal(matchesPanel, destination) : matchesPanel}
  </div>;
}

function FindBar({ chrome, form, run, input }: {
  chrome: WorkspaceChrome; form: WorkspaceForm; run: Execute; input: RefObject<HTMLInputElement | null>;
}) {
  const bar = chrome.findBar!, field = form.fields[0]!;
  const [query, set] = useState(bar.query);
  const pending = useRef<{ timer: number; send(): void }>(undefined);
  function cancel() {
    clearTimeout(pending.current?.timer);
    pending.current = undefined;
  }
  function flush() {
    const task = pending.current;
    cancel();
    task?.send();
  }
  // The submit action identifies the document even if the user switches tabs
  // before the debounce expires.
  useLayoutEffect(() => flush, []);
  function schedule(value: string) {
    cancel();
    if (value.trim()) pending.current = {
      timer: window.setTimeout(flush, 220),
      send: () => void run(form.submit, { [field.name]: value }),
    };
    else void run(form.submit, { [field.name]: '' });
  }
  function clear() {
    set('');
    schedule('');
    input.current?.focus();
  }
  const result = bar.result?.query === query ? bar.result : undefined;
  const missing = result?.total === 0 || result?.found === false;
  const disabled = !query.trim() || missing;
  const status = missing ? localText('home:noResults') : result?.total !== undefined
    ? result.current !== undefined ? <bdi dir="ltr">{result.current} / {result.total}</bdi> : localText('workspace:matchCount', { count: result.total })
    : result?.found ? localText('workspace:found') : '';
  function find(previous: boolean) {
    if (disabled) return;
    cancel();
    void run(previous ? { ...bar.previous, disabled: false } : form.submit, { [field.name]: query });
  }
  useEffect(() => {
    const advance = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const mod = event.ctrlKey || event.metaKey;
      if (event.key === 'F3' && !mod || mod && event.key.toLowerCase() === 'g') {
        event.preventDefault(); input.current?.focus(); find(event.shiftKey);
      }
    };
    window.addEventListener('keydown', advance);
    return () => window.removeEventListener('keydown', advance);
  });
  return <div className="space-find">
    <BrowserFilter icon="find" ref={input} maxLength={4096} label={field.label} value={query} autoCorrect="off"
      clear={clear} clearOnEscape={false} submit={() => find(false)}
      onCompositionStart={cancel}
      onCompositionEnd={event => schedule(event.currentTarget.value)}
      onChange={event => {
        const value = event.currentTarget.value;
        set(value);
        if (!(event.nativeEvent as InputEvent).isComposing) schedule(value);
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); find(true); }
      }} />
    <span role="status" aria-atomic="true">{status}</span>
    <button type="button" disabled={disabled} title={bar.previous.label} aria-label={bar.previous.label} onClick={() => find(true)}><Icon name="down" /></button>
    <button type="button" disabled={disabled} title={form.submit.label} aria-label={form.submit.label} onClick={() => find(false)}><Icon name="down" /></button>
    <Action item={bar.close} run={run} />
  </div>;
}

export function WorkspaceHome({ title, mobile, leave, privateWindow, children }: {
  title: string; mobile: boolean; leave(): void; privateWindow?: boolean; children?: ReactNode;
}) {
  const label = localText(privateWindow ? 'workspace:closePrivate' : 'workspace:returnHome');
  const home = <button className="space-home" type="button" aria-label={label}
    title={label} onClick={leave}>{privateWindow ? <Icon name="close" /> : <FolioSymbol size={20} />}</button>;
  return mobile ? home : <div className="space-home--capsule mm-brand-capsule">
    {home}<span className="mm-brand-capsule-sep" aria-hidden="true" />
    {children || <span className="space-home-scope" title={title}>
      {privateWindow && <Icon name="incognito" size={17} />}<bdi>{title}</bdi>
    </span>}
  </div>;
}

export function WorkspaceToolbar({ snapshot, chrome, run, leave, panelBody, panelHeader, error, clearError, suspended, openShader, viewport, videoSettings,
  pageTools, invokeTool, privateWindow }: {
  pageTools?: ActiveWorkspace['pageTools']; invokeTool?: ActiveWorkspace['pageTool']; privateWindow?: boolean;
  snapshot: WorkspaceSnapshot; chrome: WorkspaceChrome; run: Execute; leave(): Promise<void>; panelBody?: ReactNode; error?: string;
  panelHeader?: ReactNode;
  clearError(): void;
  suspended: boolean; openShader(): void; viewport: RefObject<HTMLDivElement | null>; videoSettings?: ReactNode;
}) {
  const ui = snapshot.controls!, meta = chrome.omnibox;
  const shell = useShellActions();
  const [overlay, show] = useState<'more' | 'address' | 'recent' | 'recentMore' | 'scripts' | 'scriptsMore' | 'shield'>();
  const [moreFocus, setMoreFocus] = useState<MenuFocus>('first');
  const scriptTrigger = useRef<HTMLButtonElement>(null);
  const shieldTrigger = useRef<HTMLButtonElement>(null);
  const bookmarkTrigger = useRef<HTMLButtonElement>(null);
  const bookmarkOrigin = useRef<HTMLButtonElement>(null);
  const bookmarkBar = useRef<HTMLElement>(null);
  const shield = chrome.siteActions?.find(item => item.id === 'toggleFilter');
  const overflowActions = chrome.overflowSections.flatMap(group => group.actions);
  const shieldSettings = overflowActions.find(item => item.payload?.name === 'filters');
  const switchingScripts = useRef<string>(undefined);
  const scriptOpen = overlay === 'scripts' || overlay === 'scriptsMore';
  const toggleScript: Execute = item => {
    switchingScripts.current = chrome.scriptMenu?.title;
    return run(item);
  };
  useLayoutEffect(() => {
    if (scriptOpen && !chrome.scriptMenu) show(undefined);
  }, [scriptOpen, chrome.scriptMenu]);
  const reopenButton = useRef<HTMLButtonElement>(null);
  const recentTrigger = useRef<HTMLButtonElement>(null);
  const [recentFocus, setRecentFocus] = useState<MenuFocus>('first');
  const recent = chrome.recentlyClosed;
  const recentTitle = recent?.title ?? chrome.closedTabUndo?.title;
  const recentOpen = overlay === 'recent' || overlay === 'recentMore';
  const previousOverlay = useRef(overlay);
  useLayoutEffect(() => {
    if (recentOpen && !recentTitle) show(overlay === 'recentMore' ? 'more' : undefined);
    if (previousOverlay.current === 'recentMore' && overlay === 'more' && recentFocus !== 'panel') {
      recentTrigger.current?.focus();
    } else if (previousOverlay.current === 'recent' && !overlay && !reopenButton.current && document.activeElement === document.body) {
      more.current?.focus({ preventScroll: true });
    }
    previousOverlay.current = overlay;
  }, [overlay, recentOpen, recentTitle, recentFocus]);
  const bar = useRef<HTMLDivElement>(null);
  // Change the tab strip and its overflow actions together, including after safe-area changes.
  const [available, setAvailable] = useState(() => window.innerWidth);
  const windowed = useWindowCaption() && chrome.mode === 'browser';
  const desktop = available >= 1024 || windowed, mobile = !windowed && available < 640;
  const tabs = desktop && chrome.tabs;
  const sheet = { suspended, placement: mobile ? 'compact' : tabs ? 'tabs' : 'toolbar' } as const;
  const more = useRef<HTMLButtonElement>(null);
  const tabMenu = useRef<HTMLButtonElement>(null), profileMenu = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null), [inline, setInline] = useState(false);
  const findInput = useRef<HTMLInputElement>(null);
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const isBrowser = chrome.mode === 'browser';
  const page = snapshot.tabs.find(item => item.tabId === snapshot.activeTabId);
  const insecure = page?.certificateWarning;
  const profile = snapshot.profiles.find(item => item.profileId === snapshot.activeProfileId);
  const [capture, setCapture] = useState<string>();
  const [toolFailure, setToolFailure] = useState(false);
  const working = useRef(false);
  const activeTab = useRef(page?.tabId);
  useLayoutEffect(() => {
    // Restoring Find on a different tab must not take the arrow keys from the
    // tab strip or reopen the touch keyboard.
    if (activeTab.current !== page?.tabId) {
      activeTab.current = page?.tabId;
      setCapture(undefined); setToolFailure(false);
    } else if (chrome.findBar?.open) {
      findInput.current?.focus();
      findInput.current?.select();
    }
  }, [page?.tabId, chrome.findBar?.open]);
  const tools: WorkspaceAction[] = isBrowser && page && !page.loading && !page.crashed && page.url !== 'about:blank'
    ? (pageTools ?? []).map(tool => ({
      id: tool, icon: tool === 'screenshot' ? 'camera' : tool,
      label: localText(tool === 'print' ? 'workspace:pagePrint' : tool === 'screenshot' ? 'workspace:pageCapture' : 'workspace:developerTools'),
      shortcut: tool === 'print' ? 'Ctrl+P' : tool === 'screenshot' ? 'Ctrl+Shift+S' : 'F12',
    })) : [];
  const prefs = chrome.preferences;
  const settings = !!prefs?.settingsId && snapshot.activeTabId === prefs.settingsId;
  const [fromSettings, enterSettings] = useState(false);
  useLayoutEffect(() => {
    if (!settings || chrome.activeSheet === 'settings') enterSettings(false);
  }, [settings, chrome.activeSheet]);
  const [section, selectSection] = useState(0);
  useLayoutEffect(() => { selectSection(0); }, [prefs?.settingsId, snapshot.activeProfileId]);
  const start = isBrowser && !settings && page?.url === 'about:blank';
  const [startPage, setStartPage] = useState<HTMLDivElement | null>(null);
  // Never send unfinished searches to a provider, session storage or recently closed tabs.
  const drafts = useMemo<TabDrafts>(() => new Map(), [snapshot.activeProfileId]);
  useLayoutEffect(() => {
    if (!drafts.size) return;
    const blank = new Set(snapshot.tabs.filter(item => item.url === 'about:blank').map(item => item.tabId));
    for (const id of drafts.keys()) if (!blank.has(id)) drafts.delete(id);
  }, [drafts, snapshot.tabs]);
  const internal = start || settings;
  const location = !settings && meta && (prefs?.address === 'full' || desktop && prefs?.address !== 'host'
    ? meta.fullUrl : meta.displayHost);
  const recovery = chrome.activeSheet === 'recovery';
  const manage = ui.panel && chrome.activeSheet !== 'new' && !recovery && chrome.activeSheet !== 'settings';
  const barRecords = useRecordFocus(snapshot.bookmarks.map(row => row.id),
    index => bookmarkBar.current?.querySelectorAll<HTMLButtonElement>('.record-menu > button')[index],
    () => bookmarkBar.current?.querySelector('button') ?? bookmarkTrigger.current,
    !start && !inline && !manage && !overlay ? chrome.bookmarkUndo : undefined, run);
  const child = settings && fromSettings && manage && chrome.activeSheet &&
    ['profiles', 'downloads', 'scripts', 'extensions', 'shields', 'privacy', 'permissions'].includes(chrome.activeSheet)
    ? chrome.activeSheet : undefined;
  const address = () => {
    if (!ui.primary || manage) return;
    if (start || overlay === 'address' || inline) {
      const field = document.querySelector<HTMLInputElement>('.address-editor input');
      if (field) { field.focus(); selectAddress(field); }
    } else if (!mobile && meta) setInline(true);
    else show('address');
  };
  const stopEditing = () => {
    if (inline || overlay === 'address') clearError();
    setInline(false); show(undefined);
  };
  useBackAction('drawer', inline && !suspended ? () => {
    stopEditing();
    requestAnimationFrame(() => (findInput.current ?? editButton.current)?.focus());
  } : undefined);
  useLayoutEffect(() => {
    setInline(false);
    if (!scriptOpen || !switchingScripts.current || switchingScripts.current !== chrome.scriptMenu?.title) show(undefined);
    switchingScripts.current = undefined;
  }, [snapshot.activeTabId, snapshot.activeProfileId]);
  useLayoutEffect(() => {
    const node = bar.current!;
    const observer = new ResizeObserver(() => setAvailable(node.clientWidth));
    observer.observe(node);
    setAvailable(node.clientWidth);
    return () => observer.disconnect();
  }, []);
  const closePanel = () => { if (chrome.back) void run(chrome.back); else leave(); };
  // Wait until the sheet releases its focus trap before selecting the address.
  const pendingAddress = useRef(false);
  useLayoutEffect(() => {
    if (!pendingAddress.current || manage || overlay) return;
    pendingAddress.current = false;
    address();
  }, [manage, overlay]);
  useLayoutEffect(() => {
    if (chrome.activeSheet !== 'bookmark-editor') bookmarkOrigin.current = null;
  }, [chrome.activeSheet]);
  const action: Execute = (item, data) => {
    if (item.id === 'edit') bookmarkOrigin.current = bookmarkTrigger.current;
    if (item.id === 'pageScripts' && chrome.scriptMenu) {
      show(overlay === 'more' ? 'scriptsMore' : 'scripts');
      return;
    }
    stopEditing();
    const tool = tools.includes(item) && pageTools?.find(name => name === item.id);
    if (tool && invokeTool && page) {
      if (working.current) return;
      working.current = true;
      setToolFailure(false);
      void invokeTool(tool, page.tabId, page.url).then(result => {
        if (tool === 'screenshot' && activeTab.current === page.tabId) {
          if (!result?.png?.startsWith('iVBORw0KGgo') || result.png.length > 45 * 1024 * 1024) throw Error('Invalid screenshot');
          setCapture(result.png);
        }
      }).catch(() => { if (activeTab.current === page.tabId) setToolFailure(true); })
        .finally(() => { working.current = false; });
      return;
    }
    if (item.id === chrome.mediaAccessory?.action.id) { openShader(); return; }
    if ((item.id === 'reopen' || item.id === 'reopenAll') && page && drafts.has(page.tabId)) {
      // Protect the live tab without passing its unsent search text to the plugin.
      return run(item, { ...data, keepTabId: page.tabId });
    }
    return run(item, data);
  };
  const buttons = [...chrome.primaryActions];
  if (prefs && prefs.homeButton !== 'hidden') {
    buttons.splice(prefs.homeButton === 'before' ? 0 : buttons.length - 1, 0, { ...prefs.home, icon: 'home' });
  }
  const back = buttons.find(item => item.icon === 'back'), forward = buttons.find(item => item.icon === 'forward');
  // Reserve the address, both gutters and the back and overflow targets before adding tools.
  const toolBudget = available - 120 - 8 - 2 * 48;
  const collapsed = buttons.filter(item => {
    if (item.icon === 'tabs') return toolBudget < 48;
    if (item.icon === 'home') return toolBudget < (mobile ? 3 : 4) * 48;
    if (item.icon === 'forward') return mobile || toolBudget < 3 * 48;
    if (item.icon === 'reload' || item.icon === 'stop') return toolBudget < 2 * 48;
    return false;
  });
  const primary = buttons.filter(item => !collapsed.includes(item));
  const homeInBar = !mobile || internal || back?.disabled && (isBrowser || !chrome.back);
  const tabButton = primary.find(item => item.icon === 'tabs');
  const secondary = desktop && available >= 640;
  const switchingTabs = chrome.activeSheet === 'tabs' && chrome.tabs;
  const tabSwitcher = tabButton && <Action item={tabButton} trigger={tabMenu} expanded={!!switchingTabs} run={action} />;
  const settingsAction = overflowActions.find(item => item.id === 'settings');
  const transfers = isBrowser && overflowActions.find(item => item.payload?.name === 'downloads' && item.badge);
  const transferShortcut = !!chrome.startPage?.shortcuts.some(item => item.icon === 'download');
  const transferButton = desktop && available >= 760 && !transferShortcut && transfers;
  const anchor = switchingTabs && tabButton ? tabMenu :
    chrome.activeSheet === 'bookmark-editor' && !mobile ? bookmarkOrigin :
    chrome.activeSheet === 'profiles' && tabs && secondary && chrome.profile ? profileMenu :
    ['profiles', 'tabs'].includes(chrome.activeSheet ?? '') ? more : undefined;
  const homeLabel = localText(privateWindow ? 'workspace:closePrivate' : 'workspace:returnHome');
  const switchScope = !privateWindow && !mobile && isBrowser ? shell.showWorkspaceMenu : undefined;
  const openHome = <WorkspaceHome title={chrome.title} mobile={mobile} privateWindow={privateWindow} leave={leave}>
    {switchScope ? <button className="space-home-scope" type="button" title={localText('home:scopeSwitcher')}
      aria-label={localText('home:scopeSwitcher')} aria-haspopup="dialog" aria-expanded={!!shell.workspaceMenu}
      onClick={event => switchScope(event.currentTarget, leave)} onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); switchScope(event.currentTarget, leave); }
      }}>
      <bdi>{chrome.title}</bdi><Icon name="down" size={14} /></button>
      : null}
  </WorkspaceHome>;
  const overflow = <button ref={more} type="button" aria-label={localText('workspace:more')}
    aria-expanded={overlay === 'more'} className="space-more"
    data-downloading={!!transfers && !transferButton && !transferShortcut && !!tabButton || undefined}
    {...menuButton((_, focus) => { setMoreFocus(focus); show('more'); })}>
    <Icon name="more" />{!tabButton && !!snapshot.tabs.length && isBrowser && <span className="space-badge">{snapshot.tabs.length}</span>}
  </button>;
  useEffect(() => {
    if (suspended) return;
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat ||
          document.querySelector('dialog[open]:not(.space-sheet)')) return;
      const key = event.key.toLowerCase(), mod = event.metaKey || event.ctrlKey;
      const navigate = !manage || !child && (chrome.activeSheet === 'tabs' || isRecordSheet(chrome.activeSheet));
      const selectFilter = () => {
        const filter = document.querySelector<HTMLInputElement>('dialog.space-sheet[open] .browser-filter input');
        if (!filter?.getClientRects().length) return false;
        event.preventDefault(); filter.focus(); filter.select();
        return true;
      };
      if (mod && key === 'f' && !event.altKey && !event.shiftKey && selectFilter()) return;
      const editing = event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]');
      if (isBrowser && mod && key === 'z' && !editing && !event.altKey && !event.shiftKey) {
        const scope = document.querySelector('.space-sheet[open]') ?? document.querySelector('.workspace');
        const undo = scope?.querySelector<HTMLButtonElement>('.history-undo button');
        if (undo?.getClientRects().length) { event.preventDefault(); undo.click(); return; }
      }
      const inspector = key === 'i' && event.metaKey && event.altKey && !event.shiftKey;
      if (isBrowser && !manage && (!event.altKey || inspector)) {
        const command = tools.find(item => item.id === (key === 'f12' && !mod || inspector || mod && event.shiftKey && key === 'i' ? 'devtools'
          : mod && !event.shiftKey && key === 'p' ? 'print' : mod && event.shiftKey && key === 's' ? 'screenshot' : ''));
        if (command) { event.preventDefault(); void action(command); return; }
        if (chrome.find && !chrome.findBar?.open && (key === 'f3' && !mod || mod && key === 'g')) {
          event.preventDefault();
          void action({ ...chrome.find, payload: { ...chrome.find.payload, backwards: event.shiftKey } });
          return;
        }
      }
      if (isBrowser && navigate && prefs && (mod && !event.altKey || !mod && event.altKey)) {
        const chord = (mod ? 'ctrl+' : 'alt+') + (event.shiftKey ? 'shift+' : '') + key;
        const command = [prefs.home, ...overflowActions]
          .find(item => item.shortcut?.toLowerCase() === chord);
        const target = command?.id === 'panel' ? command.payload?.name : undefined;
        if (command && command.id !== chrome.find?.id && (!manage || isRecordSheet(target))) {
          event.preventDefault();
          if (manage && target === chrome.activeSheet) selectFilter();
          else if (!command.disabled) void action(command);
          return;
        }
      }
      if (!event.altKey && navigate && !overlay && isBrowser) {
        const all = chrome.tabs;
        const cycle = event.ctrlKey && (key === 'tab' || key === 'pageup' || key === 'pagedown');
        if (all?.length && (cycle || mod && !event.shiftKey && /^[1-9]$/.test(key))) {
          const current = all.findIndex(tab => tab.tabId === snapshot.activeTabId);
          const previous = key === 'pageup' || key === 'tab' && event.shiftKey;
          const target = cycle ? (current + (previous ? -1 : 1) + all.length) % all.length
            : key === '9' ? all.length - 1 : Number(key) - 1;
          event.preventDefault();
          if (target === current && manage) closePanel();
          else if (all[target] && target !== current) void action(all[target].select);
          return;
        }
        if (!manage && !event.shiftKey && (key === 'f5' || mod && key === 'r')) {
          event.preventDefault();
          const reload = buttons.find(item => item.icon === 'reload');
          if (reload && !reload.disabled) void action(reload);
          return;
        }
      }
      if (mod && !event.altKey && navigate && isBrowser && key === 't') {
        event.preventDefault();
        const command = event.shiftKey ? chrome.reopenTab : chrome.newTab;
        if (command && !command.disabled) void action(command);
      } else if (event.shiftKey) return;
      else if (mod && !event.altKey && !manage && isBrowser && key === 'w' && page) {
        const command = chrome.tabs?.find(item => item.tabId === page.tabId)?.close;
        if (command) { event.preventDefault(); if (!command.disabled) void action(command); }
      } else if (meta && navigate && addressShortcut(event)) {
        event.preventDefault();
        if (manage || overlay && overlay !== 'address') {
          pendingAddress.current = true;
          if (manage) closePanel();
          else show(undefined);
        } else address();
      } else if (mod && !event.altKey && key === 'f' && chrome.find && !manage) {
        event.preventDefault();
        if (chrome.findBar?.open) {
          stopEditing();
          requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
        } else void action(chrome.find);
      } else if (event.altKey && !mod && !editing && !overlay && !manage) {
        if (key === 'arrowleft' && !isBrowser) { event.preventDefault(); closePanel(); }
        else if (key === 'arrowleft' || key === 'arrowright') {
          event.preventDefault();
          const command = key === 'arrowleft' ? back : forward;
          if (command && !command.disabled) void action(command);
        }
      }
    };
    // The document in a native child view cannot bubble key events into this window.
    // Drop shortcuts queued before a tab switch or while a panel covers the child.
    const shortcut = (event: Event) => {
      const { tabId, key, ctrlKey, shiftKey, altKey } = (event as CustomEvent).detail;
      if (!isBrowser || !page || tabId !== page.tabId || internal || manage || overlay || document.querySelector('dialog[open]')) return;
      window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, shiftKey, altKey, cancelable: true }));
    };
    window.addEventListener('keydown', keys);
    window.addEventListener('host-web-shortcut', shortcut);
    return () => {
      window.removeEventListener('keydown', keys);
      window.removeEventListener('host-web-shortcut', shortcut);
    };
  });
  useBackAction('drawer', !suspended && !inline && overlay === undefined && chrome.findBar?.open ? () => { void run(chrome.findBar!.close); } : undefined);
  const editor = ui.primary?.fields[0] && <AddressEditor key={ui.primary.key} chrome={chrome} snapshot={snapshot}
    form={ui.primary} run={run} done={stopEditing} drafts={start ? drafts : undefined}
    inline={inline || start} error={!manage && (!overlay || overlay === 'address') ? error : undefined} clearError={clearError}
    privateNotice={start && profile?.ephemeral}
    startPage={start ? startPage : undefined} mobile={mobile} />;
  const managementSheet = (body: ReactNode, search?: ReactNode) => ui.panel &&
    <Sheet key={chrome.activeSheet} title={ui.panel.title} {...sheet} error={error} anchor={anchor} back={!anchor || mobile}
      headerAction={switchingTabs ? <>{chrome.newTab && <Action item={chrome.newTab} run={action} />}{search}</> : panelHeader}
      guard={chrome.activeSheet === 'script-editor' || chrome.activeSheet === 'bookmark-editor'} close={closePanel}>
      {body}
    </Sheet>;
  return <>
    {capture && !suspended && <PageScreenshot png={capture} close={() => setCapture(undefined)} />}
    {toolFailure && !suspended && <Modal alert title={localText('workspace:actionFailed')} onCancel={() => setToolFailure(false)}>
      <button autoFocus className="primary" onClick={() => setToolFailure(false)}>{localText('common:close')}</button>
    </Modal>}
    {tabs && <div className="browser-tab-bar" onKeyDown={event => {
      if (event.key !== 'Escape' || !start || suspended || manage || overlay || chrome.findBar?.open ||
          event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const field = bar.current?.querySelector<HTMLInputElement>('.address-field input');
      if (!field) return;
      event.preventDefault(); event.stopPropagation();
      field.focus({ preventScroll: true });
    }}>
      {openHome}
      <BrowserTabs chrome={chrome} snapshot={snapshot} run={action} drafts={drafts} />
      {chrome.newTab && <Action item={chrome.newTab} run={action} />}
      <div className="browser-tab-end">
      {tabSwitcher}
      {privateWindow && <span className="browser-private"><Icon name="incognito" size={17} /><bdi>{localText('workspace:privateMode')}</bdi></span>}
      {chrome.reopenTab && (!chrome.reopenTab.disabled || overlay === 'recent') && <button className="browser-reopen" type="button" ref={reopenButton}
        aria-label={chrome.reopenTab.label} aria-haspopup={recent ? 'dialog' : undefined} aria-expanded={recent ? overlay === 'recent' : undefined}
        title={chrome.reopenTab.label + (chrome.reopenTab.shortcut ? ' (' + chrome.reopenTab.shortcut + ')' : '')}
        onContextMenu={event => {
          if (!recent) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          setRecentFocus(event.clientX || event.clientY ? 'panel' : 'first');
          show('recent');
        }}
        onKeyDown={event => {
          if (!recent || !(event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return;
          event.preventDefault(); event.stopPropagation();
          setRecentFocus(event.key === 'ArrowUp' ? 'last' : 'first');
          show('recent');
        }}
        onClick={() => void action(chrome.reopenTab!)}><Icon name="reopen" size={19} /></button>}
      <div className="browser-profile">{secondary && chrome.profile && <Action item={chrome.profile} trigger={profileMenu}
        expanded={!child && chrome.activeSheet === 'profiles'} run={action} text={!!profile && !profile.builtInDefault} />}</div>
      {overflow}
      </div>
    </div>}
    <div ref={bar} className="space-bar" role="toolbar" aria-label={chrome.title} data-mode={chrome.mode}
      data-start={start || undefined} data-loading={!!page?.loading}>
      {!tabs && (!mobile || internal) && openHome}
      {primary.filter(item => item !== tabButton && item.icon !== 'shader' && !(internal && mobile && item.disabled)).map((item, index) =>
        mobile && item === back && homeInBar ? <span key={index}>{openHome}</span> :
          <Action key={index} item={!isBrowser && item === back && item.disabled && chrome.back ?
            { ...chrome.back, label: item.label, icon: 'back' } : item} run={action} />)}
      {start || inline ? editor : ui.primary && <button ref={editButton} className="address-capsule" type="button" title={settings ? prefs?.title : meta?.fullUrl || chrome.title}
        aria-label={settings ? prefs?.title : meta ? localText('workspace:editAddress') : ui.primary.fields[0]?.label}
        aria-description={location ? meta?.fullUrl : undefined}
        onPointerDown={event => {
          swiped.current = false;
          if (!isBrowser || !mobile || event.pointerType !== 'touch' || !event.isPrimary) return;
          swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerCancel={() => { swipe.current = null; }}
        onPointerUp={event => {
          const press = swipe.current;
          if (!press || press.id !== event.pointerId || !chrome.tabs) return;
          swipe.current = null;
          const dx = press.x - event.clientX;
          if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(press.y - event.clientY) * 2) return;
          swiped.current = true;
          const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
          const index = chrome.tabs.findIndex(item => item.tabId === snapshot.activeTabId);
          const next = chrome.tabs[index + (rtl ? -1 : 1) * Math.sign(dx)];
          if (next && !next.select.disabled) void action(next.select);
        }}
        onClick={event => { if (!swiped.current || !event.detail) address(); }} disabled={!!manage}>
        {settings ? <Icon size={16} name="settings" /> : insecure ? <span className="certificate-warning" title={localText('workspace:certificateTitle')}>
          <Icon size={16} name="warning" /><span className="sr-only">{localText('workspace:certificateTitle')}</span>
        </span> : <Icon size={16} name={meta?.security === 'https' ? 'lock' : meta?.security === 'http' ? 'warning' : 'search'} />}
        {location ? <BrowserLocation url={location} keepRootSlash /> :
          <bdi>{settings ? prefs?.title : meta ? localText('workspace:address') : chrome.title}</bdi>}
      </button>}
      {secondary && chrome.bookmark && <Action item={{ ...chrome.bookmark, pressed: undefined }} run={action}
        trigger={bookmarkTrigger} expanded={chrome.activeSheet === 'bookmark-editor'} />}
      {secondary && chrome.siteActions?.map(item => item === shield ?
        <Action key={item.id} item={{ ...item, input: undefined, pressed: undefined }} label={shieldSettings?.label}
          run={() => { setInline(false); show('shield'); }} trigger={shieldTrigger} expanded={overlay === 'shield'} /> :
        <Action key={item.id} item={item} run={action}
        trigger={item.id === 'pageScripts' ? scriptTrigger : undefined} expanded={item.id === 'pageScripts' ? overlay === 'scripts' : undefined} />)}
      {transferButton && <Action item={transferButton} run={action} />}
      {profile?.ephemeral && !tabs && <span className="browser-private" title={localText('workspace:privateMode')}>
        <Icon name="incognito" size={18} /><span className="sr-only">{localText('workspace:privateMode')}</span></span>}
      {!tabs && tabSwitcher}
      {!tabs && overflow}
    </div>
    {prefs?.bar.pressed && ui.primary && <nav className="bookmark-bar" ref={bookmarkBar} aria-label={prefs.bar.label}>
      <button type="button" onClick={() => void action(prefs.bookmarks)}><Icon name="folder" size={16} />{prefs.bookmarks.label}</button>
      {snapshot.bookmarks.map((row, index) => {
        const actions = linkActions(snapshot, row.url, row.id);
        return <RecordMenu key={row.id} name={row.title} url={row.url} actions={actions} run={barRecords.execute} contextTrigger={bookmarkOrigin}
          onFocus={() => barRecords.remember(row.id, index)}>
          <button type="button" title={row.title + '\n' + row.url} aria-description={row.url}
            {...browserLink(actions, run, () => void action(ui.primary!.submit, { address: row.url }))}>
            <Icon name="bookmark" size={15} /><bdi>{row.title}</bdi>
          </button>
        </RecordMenu>;
      })}
    </nav>}
    {barRecords.notice}
    {chrome.findBar?.open && ui.tools && <FindBar chrome={chrome} form={ui.tools} run={run} input={findInput} key={ui.tools.key} />}
    {settings && prefs ? <BrowserSettings preferences={prefs} selected={section} select={selectSection} run={(item, data) => {
      if (item.id === 'panel') enterSettings(true);
      return run(item, data);
    }} videoSettings={videoSettings} detail={child && ui.panel ? {
      key: child, title: ui.panel.title, controls: panelHeader, body: panelBody, back: closePanel,
    } : undefined} /> :
      start ? <div ref={setStartPage} className="space-start"><h1 className="sr-only">{chrome.startPage?.title}</h1></div> :
      recovery ? <div className="space-start recovery"><h2>{ui.panel?.title}</h2>{panelBody}</div> :
        <div className="workspace-surface" aria-label={page?.title || page?.url} aria-busy={!!page?.loading} ref={viewport} />}
    {error && !overlay && !inline && !start && (!manage || child) && <p role="alert">{error}</p>}
    {overlay === 'address' && !start && <Sheet hideHeader title={meta ? localText('workspace:addressSearch') : chrome.title} close={stopEditing}
      {...sheet}>{editor}</Sheet>}
    {overlay === 'shield' && shield && <Sheet title={meta?.displayHost || chrome.title} {...sheet}
      anchor={shieldTrigger} close={() => show(undefined)} error={error}
      footer={shieldSettings && <Action item={shieldSettings} run={action} text />}>
      <div className="space-grid"><Action item={shield} text run={run} /></div>
    </Sheet>}
    {scriptOpen && chrome.scriptMenu && <Sheet title={chrome.scriptMenu.title} {...sheet} back={overlay === 'scriptsMore'}
      anchor={overlay === 'scriptsMore' ? more : scriptTrigger} error={error}
      close={() => show(overlay === 'scriptsMore' ? 'more' : undefined)}
      footer={<Action item={chrome.scriptMenu.manage} text run={action} />}>
      <div className="space-grid"><Action item={chrome.scriptMenu.master} text run={toggleScript} /></div>
      <section className="space-grid site-script-list">
        {chrome.scriptMenu.items.map(item => <Action key={String(item.payload?.id)} item={item} text run={toggleScript} />)}
      </section>
    </Sheet>}
    {overlay === 'more' && <Sheet title={meta?.displayHost || chrome.title} anchor={more} close={() => show(undefined)} {...sheet}
      menuFocus={moreFocus}
      footer={settingsAction && <Action item={settingsAction} run={action} text />}>
      {chrome.siteActions?.length ? <div className="space-grid space-site-actions">
        {chrome.siteActions.map(item => <Action key={item.id} item={item} run={action} text />)}
      </div> : null}
      {collapsed.some(item => !item.disabled) && <div className="space-grid">{collapsed.filter(item => !item.disabled)
        .map(item => <Action key={item.icon} item={item} run={action} text />)}</div>}
      {chrome.overflowSections.map(group => {
        const items = group.actions.flatMap(item => item.id === chrome.find?.id ? [item, ...tools] : [item]).filter(item => item !== settingsAction && !(isBrowser && item.disabled && !item.disabledReason) &&
          !(tabs && secondary && chrome.profile && item.payload?.name === 'profiles'));
        return items.length > 0 && <section key={group.label} aria-label={group.label}>
          <div className="space-grid">{items.map((item, index) => item.id === chrome.reopenTab?.id && recent ?
            <div className="recent-split" key={index}>
              <Action item={item} text run={action} />
              <button type="button" ref={recentTrigger} aria-label={recent.title} title={recent.title} aria-haspopup="dialog"
                onClick={event => {
                  setRecentFocus(event.detail ? 'panel' : 'first'); show('recentMore');
                }}>{recent.items.length}<Icon name="chevron-right" size={16} /></button>
            </div> : <Action key={index} item={item} text run={action} />)}</div>
        </section>;
      })}
      {!homeInBar && !privateWindow && <div className="space-grid">
        <button onClick={leave}><Icon name="home" />{homeLabel}</button>
      </div>}
    </Sheet>}
    {recentOpen && recentTitle && <RecentlyClosedTabs chrome={chrome} run={run} action={action}
      sheet={(list, notice) => <Sheet title={recentTitle} {...sheet} back={overlay === 'recentMore'} menuFocus={recentFocus}
        anchor={overlay === 'recent' && tabs ? reopenButton : more}
        close={() => show(overlay === 'recentMore' ? 'more' : undefined)}
        footer={notice || recent?.restoreAll ? <>{notice}{recent?.restoreAll && <Action item={recent.restoreAll} text run={action} />}</> : null}>
        {list}
      </Sheet>} />}
    {manage && !child && (switchingTabs ?
      <BrowserTabs chrome={chrome} snapshot={snapshot} run={action} sheet={managementSheet} drafts={drafts} /> :
      managementSheet(panelBody))}
  </>;
}
