import type { WorkspaceChrome } from '@mediamanager/plugin-sdk';
import { useRef, useState } from 'react';
import { BrowserAddressEditor } from './browser-address';
import { Icon } from './icon';
import { message as t } from '@mediamanager/i18n';
import { ListItemTools, useListReorder } from './list-reorder';
import type { Execute } from './workspace-chrome';
import './startup-settings.css';

type Item = NonNullable<WorkspaceChrome['preferences']>['sections'][number]['items'][number];
type Startup = Extract<Item, { startup: unknown }>['startup'];

export function StartupSettings({ startup, run }: { startup: Startup; run: Execute }) {
  const { choices, pages, current, add } = startup;
  const [draft, setDraft] = useState<{ page?: string }>();
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLOListElement>(null), addButton = useRef<HTMLButtonElement>(null);
  const editing = pages.find(item => item.url === draft?.page);
  const blocked = !!draft || busy;
  const reorder = useListReorder(blocked);
  function close(url = draft?.page) {
    reorder.rememberFocus(undefined, () => [...list.current?.querySelectorAll<HTMLButtonElement>('.start-page-link') ?? []]
      .find(link => link.title === url) ?? addButton.current);
    setDraft(undefined);
  }
  async function change(index: number, to?: number) {
    const item = pages[index], target = to == null ? undefined : pages[to];
    if (blocked || !item || to === index || to != null && !target) return;
    reorder.rememberFocus(index, () => addButton.current);
    setBusy(true);
    try {
      if (to == null) await run(item.remove);
      else if (target) await run(to < index ? item.up : item.down, { target: target.url });
    } finally { setBusy(false); }
  }
  const editor = draft && <BrowserAddressEditor label={startup.address} value={editing?.url ?? ''} submit={editing?.edit ?? add} run={run}
    save={startup.save} cancel={startup.cancel} invalid={startup.invalid} close={close}
    conflict={url => pages.some(item => item.url === url && item !== editing) ? startup.duplicate : undefined} />;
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
          if (!action.pressed) { setDraft(undefined); void run(action); }
        }}><i aria-hidden="true" />{action.label}</button>)}
    </div>
    {choices.find(item => item.pressed)?.payload?.value === 'pages' && <div className="start-pages">
      {!!pages.length && <ol className="list-rows" ref={list} aria-busy={busy}>{pages.map((item, index) => {
        const edit = () => setDraft({ page: item.url });
        const move = (to: number) => void change(index, to);
        const scheme = item.url.startsWith('https://') ? 'https://' : '';
        const split = item.url.indexOf('/', item.url.indexOf('://') + 3);
        const host = item.url.slice(scheme.length, split < 0 ? undefined : split);
        const path = split < 0 ? '' : item.url.slice(split);
        return <li key={item.url} {...reorder.row(index)}>
          {editing === item ? editor : <>
            {pages.length > 1 && reorder.handle(index, move, t('catalog:moveItem'))}
            <button type="button" className="start-page-link" title={item.url} aria-label={item.edit.label + ' ' + item.url}
              disabled={blocked} onClick={edit}>
              <bdi dir="ltr"><span>{scheme && <span className="start-page-scheme">{scheme}</span>}{host}</span>
                {path && path !== '/' && <span>{path}</span>}</bdi>
            </button>
            <ListItemTools title={item.url} disabled={blocked} edit={{ label: item.edit.label, icon: 'edit', run: edit }}
              move={{ labels: [item.up.label, item.down.label], ...reorder.moves(index, pages.length, move) }}
              remove={{ label: item.remove.label, run: () => void change(index) }} />
          </>}
        </li>;
      })}</ol>}
      {draft && !editing && editor}
      {!draft && <div className="start-page-buttons">
        <button ref={addButton} disabled={busy} type="button" className="secondary" onClick={() => {
          setDraft({});
        }}><Icon name="plus" size={17} />{add.label}</button>
        <button type="button" disabled={busy || current.disabled} className="secondary" onClick={() => void run(current)}>{current.label}</button>
      </div>}
    </div>}
  </div>;
}
