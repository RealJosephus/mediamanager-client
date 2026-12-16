import type { WorkspaceChrome } from '@mediamanager/plugin-sdk';
import { useId, useRef, useState } from 'react';
import { Icon } from './icon';
import { message as t } from '@mediamanager/i18n';
import { AnchoredPopover } from './selection-controls';
import type { Execute } from './workspace-chrome';
import './startup-settings.css';

type Item = NonNullable<WorkspaceChrome['preferences']>['sections'][number]['items'][number];
type Startup = Extract<Item, { startup: unknown }>['startup'];

export function StartupSettings({ startup, run }: { startup: Startup; run: Execute }) {
  const { choices, pages, current, add } = startup;
  const [draft, setDraft] = useState<{ page?: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const address = useId();
  const list = useRef<HTMLOListElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const editing = pages.find(item => item.url === draft?.page);
  function close(page = draft?.page) {
    setDraft(undefined);
    setError('');
    requestAnimationFrame(() => {
      const link = [...list.current?.querySelectorAll<HTMLButtonElement>('.start-page-link') ?? []].find(item => item.title === page);
      (link ?? addButton.current)?.focus();
    });
  }
  async function save() {
    if (!draft || busy) return;
    let url = draft.text.trim();
    if (!url) return;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && /^[^\s/:]+(?::\d+)?(?:[/?#]|$)/.test(url)) url = 'https://' + url;
    try {
      const target = new URL(url);
      if (!/^https?:\/\/[^/\s]/i.test(url) || target.username || target.password || target.href.length > 32768) throw Error();
      url = target.href;
    } catch { setError(startup.invalid); return; }
    if (pages.some(item => item.url === url && item !== editing)) { setError(startup.duplicate); return; }
    setBusy(true);
    try { if (await run(editing?.edit ?? add, { value: url })) close(url); }
    finally { setBusy(false); }
  }
  const editor = draft && <form className="start-page-editor" onSubmit={event => {
    event.preventDefault(); void save();
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <label htmlFor={address}>{startup.address}</label>
    <input id={address} autoFocus dir="ltr" inputMode="url" autoComplete="off" autoCorrect="off" spellCheck={false}
      aria-invalid={!!error} aria-describedby={error ? address + '-error' : undefined}
      placeholder="https://" value={draft.text} readOnly={busy}
      onFocus={event => {
        const input = event.currentTarget;
        input.select();
        // Keep the origin visible when the selected address is wider than the field.
        requestAnimationFrame(() => {
          if (input.selectionStart === 0 && input.selectionEnd === input.value.length) input.scrollLeft = 0;
        });
      }} onChange={event => { setError(''); setDraft({ ...draft, text: event.target.value }); }} />
    {error && <small role="alert" id={address + '-error'}>{error}</small>}
    <div><button type="button" className="secondary" disabled={busy} onClick={() => close()}>{startup.cancel}</button>
      <button type="submit" className="primary" disabled={busy || !draft.text.trim() || draft.text.trim() === draft.page}>{startup.save}</button></div>
  </form>;
  return <div className="startup-settings">
    <div role="radiogroup" aria-labelledby="startup-heading" onKeyDown={event => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio]')];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const forward = event.key === 'ArrowDown' || event.key === (getComputedStyle(event.currentTarget).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
        (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
      buttons[next]?.click();
    }}>
      {choices.map(action => <button key={action.label} type="button" role="radio" aria-checked={!!action.pressed}
        tabIndex={action.pressed ? 0 : -1} disabled={busy} onClick={() => {
          if (!action.pressed) { setDraft(undefined); setError(''); void run(action); }
        }}><i aria-hidden="true" />{action.label}</button>)}
    </div>
    {choices.find(item => item.pressed)?.payload?.value === 'pages' && <div className="start-pages">
      {!!pages.length && <ol ref={list}>{pages.map((item, index) => <li key={item.url}>
        {editing === item ? editor : <>
          <button type="button" className="start-page-link" title={item.url} aria-label={item.edit.label + ' ' + item.url} disabled={!!draft}
            onClick={() => setDraft({ page: item.url, text: item.url })}>
            <Icon name="globe" size={18} /><bdi dir="ltr">{item.url}</bdi>
          </button>
          <button type="button" className="start-page-more" title={t('workspace:more')} disabled={!!draft}
            aria-label={t('workspace:more') + ' ' + item.url} aria-haspopup="dialog" aria-expanded={menu === item.url}
            onClick={event => { trigger.current = event.currentTarget; setMenu(item.url); }}>
            <Icon name="more" size={18} />
          </button>
          {menu === item.url && <AnchoredPopover title={item.url} trigger={trigger} align="end" width={228}
            className="start-page-menu" onClose={() => setMenu(undefined)}>
            {(['edit', 'up', 'down', 'remove'] as const).map(key => {
              if (key === 'up' && !index || key === 'down' && index === pages.length - 1) return null;
              return <button type="button" className="anchored-popover-item" key={key} onClick={async () => {
                setMenu(undefined);
                if (key === 'edit') {
                  setDraft({ page: item.url, text: item.url });
                } else {
                  if (await run(item[key]) && key === 'remove') close((pages[index + 1] ?? pages[index - 1])?.url);
                }
              }}><Icon name={key === 'remove' ? 'trash' : key} size={17} />{item[key].label}</button>;
            })}
          </AnchoredPopover>}
        </>}
      </li>)}</ol>}
      {draft && !editing && editor}
      {!draft && <div className="start-page-buttons">
        <button ref={addButton} type="button" className="secondary" onClick={() => {
          setDraft({ text: '' });
        }}><Icon name="plus" size={17} />{add.label}</button>
        <button type="button" disabled={current.disabled} className="secondary" onClick={() => void run(current)}>{current.label}</button>
      </div>}
    </div>}
  </div>;
}
