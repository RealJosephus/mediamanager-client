import type { WorkspaceAction } from '@mediamanager/plugin-sdk';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { message as t } from '@mediamanager/i18n';
import { useId, useRef, useState } from 'react';
import { revealSettingsEditor } from './settings-editor';
import type { Execute } from './workspace-chrome';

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
      <input id={id} ref={input} type="url" inputMode="url" dir="ltr" spellCheck={false} autoCorrect="off" autoCapitalize="off"
        autoComplete="off" autoFocus={!!close} placeholder={placeholder ?? 'https://'} value={text} readOnly={busy}
        aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined}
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
      {error && <span role="alert" id={id + '-error'}>{error}</span>}
      {editing && <div>
        <button type="button" className="secondary" disabled={busy} onClick={() => finish()}>{cancel ?? t('common:cancel')}</button>
        <button type="submit" className="primary" disabled={busy || !!close && (!text.trim() || text.trim() === value)}>{save ?? submit.label}</button>
      </div>}
    </div>
  </form>;
}
