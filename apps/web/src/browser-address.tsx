import { readableBrowserPath, type WorkspaceAction, type WorkspaceForm, type WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { message as t } from '@mediamanager/i18n';
import { useId, useRef, useState, type ComponentProps } from 'react';
import { revealSettingsEditor } from './settings-editor';
import { ChoiceMenu } from './selection-controls';
import { Icon } from './icon';
import type { Execute } from './workspace-chrome';
import './browser-address.css';

function webAddress(text: string) {
  let value = text.trim();
  if (!value) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && /^[^\s/:]+(?::\d+)?(?:[/?#]|$)/.test(value)) value = 'https://' + value;
  if (!/^https?:\/\/[^/\s]/i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.href.length <= 32768) return url.href;
  } catch { /* The field reports the localized validation error. */ }
}

// The parent button announces the full URL. Narrow rows can omit HTTPS but keep explicit ports.
export function BrowserLocation({ url, keepRootSlash }: { url: string; keepRootSlash?: boolean }) {
  const scheme = url.startsWith('https://') ? 'https://' : '';
  const split = url.indexOf('/', url.indexOf('://') + 3);
  const host = url.slice(scheme.length, split < 0 ? undefined : split);
  const port = host.match(/:\d+$/)?.[0];
  const path = split < 0 ? '' : readableBrowserPath(url.slice(split));
  return <bdi className="browser-location" dir="ltr" aria-hidden="true">
    <span className="address-origin">
      <span className="address-host">{scheme && <span className="address-scheme">{scheme}</span>}{port ? host.slice(0, -port.length) : host}</span>
      {port && <span className="address-port">{port}</span>}
    </span>
    {path && (keepRootSlash || path !== '/') && <span className="address-path">{path}</span>}
  </bdi>;
}

export function BrowserRecordLabel({ name, url, detail, folder, wrapTitle }: {
  name: string; url?: string; detail?: string; folder?: string; wrapTitle?: boolean;
}) {
  return <span className="record-label" data-wrap={wrapTitle || undefined}>
    <bdi>{name === url ? readableBrowserPath(name) : name}</bdi>
    {detail && <small className={url ? 'record-state' : undefined}><bdi>{detail}</bdi></small>}
    {url && <small className="record-location">
      <BrowserLocation url={url} />
      {folder && <span className="record-folder"><Icon name="folder" size={12} /><bdi>{folder}</bdi></span>}
    </small>}
  </span>;
}

function BrowserField({ id, error, type, ...props }: ComponentProps<'input'> & { id: string; error?: string }) {
  return <>
    <input id={id} type={type} dir={type === 'url' ? 'ltr' : 'auto'} inputMode={type === 'url' ? 'url' : undefined}
      spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" aria-invalid={!!error}
      aria-describedby={error ? id + '-error' : undefined} {...props} />
    {error && <span role="alert" id={id + '-error'}>{error}</span>}
  </>;
}

export function bookmarkFolderNames(snapshot: WorkspaceSnapshot, includeEmpty = false) {
  const names = new Set(snapshot.bookmarks.map(row => row.folder).filter((value): value is string => !!value));
  if (includeEmpty) snapshot.bookmarkFolders?.forEach(row => names.add(row.path.join(' / ')));
  return [...names].sort();
}

export function BookmarkFolders({ labels, selected, select, compact, disabled }: {
  labels: string[]; selected: number; select(index: number): void; compact?: boolean; disabled?: boolean;
}) {
  return <ChoiceMenu className={compact ? 'bookmark-folder-picker' : 'record-folders'} label={t('workspace:folders')}
    hideLabel iconOnly={compact} triggerIcon="folder" disabled={disabled} value={selected < 0 ? undefined : selected}
    choices={labels.map((label, value) => ({ value, label }))} onChange={select} />;
}

export function BookmarkEditor({ form, run, snapshot }: { form: WorkspaceForm; run: Execute; snapshot: WorkspaceSnapshot }) {
  const id = useId();
  const folders = bookmarkFolderNames(snapshot, true);
  const folderInput = useRef<HTMLInputElement>(null);
  const [folder, setFolder] = useState(form.fields.find(field => field.name === 'folder')?.value ?? '');
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function apply(action: WorkspaceAction, data?: Record<string, string>) {
    if (busy || action.disabled) return;
    setBusy(true);
    try { await run(action, data); }
    finally { setBusy(false); }
  }
  return <form className="bookmark-editor" autoComplete="off" noValidate onSubmit={async event => {
    event.preventDefault();
    if (busy || form.submit.disabled) return;
    const node = event.currentTarget;
    const data = Object.fromEntries(new FormData(node)) as Record<string, string>;
    const url = webAddress(data.url ?? '');
    if (!data.title?.trim() || !url) {
      const field = !data.title?.trim() ? 'title' : 'url';
      setProblem(field);
      const input = node.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    await apply(form.submit, { ...data, url });
  }}>
    <div className="bookmark-fields" data-scroll>
      {form.fields.map(field => {
        const choose = field.name === 'folder' && folders.length > 0;
        return <div key={field.name} className="bookmark-field" ref={revealSettingsEditor}>
          <label htmlFor={id + field.name}>{field.label}</label>
          <div className="bookmark-value">
            <BrowserField id={id + field.name} name={field.name} type={field.name === 'url' ? 'url' : 'text'}
              required={field.required} defaultValue={field.value} autoFocus={field.focus} readOnly={busy}
              error={problem === field.name ? field.invalid ?? t('fields:required') : undefined}
              ref={choose ? folderInput : undefined} onInput={event => {
                if (choose) setFolder(event.currentTarget.value);
                if (problem === field.name) setProblem(undefined);
              }}
              onKeyDown={event => {
                if (!choose || event.key !== 'ArrowDown' || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.metaKey) return;
                event.preventDefault();
                event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.choice-trigger')?.click();
              }} />
            {choose && <BookmarkFolders compact disabled={busy} labels={folders} selected={folders.indexOf(folder)}
              select={index => {
                const input = folderInput.current;
                if (!input) return;
                input.value = folders[index]!;
                // Preserve the original value for the sheet's unsaved-changes guard.
                input.dispatchEvent(new Event('input', { bubbles: true }));
              }} />}
          </div>
        </div>;
      })}
    </div>
    <div className="dialog-actions">
      {form.remove && <button type="button" className="secondary" data-danger disabled={busy || form.remove.disabled}
        onClick={() => void apply(form.remove!)}>{form.remove.label}</button>}
      <button className="primary workspace-submit" type="submit" disabled={busy || form.submit.disabled}>{form.submit.label}</button>
    </div>
  </form>;
}

export function BrowserAddressEditor({ label, value, submit, run, placeholder, invalid, cancel, save, conflict, close }: {
  label: string; value: string; submit: WorkspaceAction; run: Execute; placeholder?: string;
  invalid?: string; cancel?: string; save?: string; conflict?(url: string): string | undefined; close?(url?: string): void;
}) {
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const text = draft ?? value, editing = !!close || text !== value;
  function finish(url?: string) {
    if (close) close(url);
    else { setDraft(undefined); setError(''); input.current?.focus(); }
  }
  useBackAction('drawer', editing ? () => { if (!busy) finish(); } : undefined);
  return <form ref={revealSettingsEditor} className={'browser-address-editor ' + (close ? 'start-page-editor' : 'browser-setting browser-home-field')}
    noValidate onSubmit={async event => {
      event.preventDefault();
      if (busy || !editing || close && !text.trim()) return;
      const url = webAddress(text);
      const problem = url === undefined ? invalid : conflict?.(url);
      if (problem || url === undefined) {
        setError(problem ?? t('workspace:invalidAddress'));
        input.current?.focus();
        return;
      }
      if (url === value) { finish(); return; }
      setBusy(true);
      try { if (await run(submit, { value: url })) finish(url); }
      finally { setBusy(false); }
    }}>
    <label htmlFor={id}>{label}</label>
    <div>
      <BrowserField id={id} ref={input} type="url" error={error} autoFocus={!!close}
        placeholder={placeholder ?? 'https://'} value={text} readOnly={busy}
        onFocus={event => {
          if (!close || draft !== undefined) return;
          const field = event.currentTarget;
          field.select();
          // Keep the origin visible when the selected address is wider than the field.
          requestAnimationFrame(() => {
            if (field.selectionStart === 0 && field.selectionEnd === field.value.length) field.scrollLeft = 0;
          });
        }}
        onChange={event => { setError(''); setDraft(event.currentTarget.value); }} />
      {editing && <div>
        <button type="button" className="secondary" disabled={busy} onClick={() => finish()}>{cancel ?? t('common:cancel')}</button>
        <button type="submit" className="primary" disabled={busy || !!close && (!text.trim() || text.trim() === value)}>{save ?? submit.label}</button>
      </div>}
    </div>
  </form>;
}
