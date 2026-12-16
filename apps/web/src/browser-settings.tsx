import type { WorkspaceChrome } from '@mediamanager/plugin-sdk';
import { isIconName } from '@mediamanager/design-tokens';
import { useId, useState, type ReactNode } from 'react';
import { message as t } from '@mediamanager/i18n';
import { Icon } from './icon';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import type { Execute } from './workspace-chrome';
import './browser-settings.css';
import { WebsiteLanguageSettings } from './website-languages';
import { StartupSettings } from './startup-settings';

type Preferences = NonNullable<WorkspaceChrome['preferences']>;
type Item = Preferences['sections'][number]['items'][number];

function AgentEditor({ agent, run }: { agent: Extract<Item, { agent: unknown }>['agent']; run: Execute }) {
  const id = useId();
  const [draft, edit] = useState<string>();
  const [busy, setBusy] = useState(false);
  const value = draft ?? agent.value;
  const invalid = !value.trim() || value.length > 2048 || /[^\x20-\x7e]/.test(value);
  const changed = value.trim() !== agent.value || invalid;
  async function save(next: string) {
    if (busy) return;
    setBusy(true);
    try { if (await run(agent.submit, { value: next === agent.original ? '' : next })) edit(undefined); }
    finally { setBusy(false); }
  }
  return <form className="agent-editor" onSubmit={event => {
    event.preventDefault();
    if (!invalid && changed) void save(value.trim());
  }}>
    <div className="agent-heading">
      <label id={id + '-label'} htmlFor={id}>{agent.label}</label>
      <button type="button" className="secondary" disabled={busy || (!changed && agent.value === agent.original)}
        aria-describedby={id + '-label'} onClick={() => {
          if (agent.value === agent.original) edit(undefined);
          else void save(agent.original);
        }}>{agent.reset}</button>
    </div>
    <textarea id={id} dir="ltr" spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
      rows={4} value={value} readOnly={busy} aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
      onChange={event => edit(event.target.value)} onKeyDown={event => {
        if (changed && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); edit(undefined); }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
      }} />
    {invalid && <small id={id + '-error'} role="alert">{agent.invalid}</small>}
    {changed && <div>
      <button type="button" className="secondary" onClick={() => edit(undefined)} disabled={busy}>{agent.cancel}</button>
      <button type="submit" className="primary" disabled={busy || invalid}>{agent.submit.label}</button>
    </div>}
  </form>;
}

function Setting({ item, run }: { item: Item; run: Execute }) {
  const id = useId();
  const [draft, setDraft] = useState<string>();
  if ('languages' in item) return <WebsiteLanguageSettings {...item} run={run} />;
  if ('agent' in item) return <AgentEditor agent={item.agent} run={run} />;
  if ('startup' in item) return <StartupSettings {...item} run={run} />;
  if ('choices' in item) return <div className="browser-setting">
    <span>{item.label}{item.detail && <small>{item.detail}</small>}</span>
    <ChoiceMenu label={item.label} hideLabel value={String(item.choices.findIndex(option => option.pressed))}
      choices={item.choices.map((option, i) => ({ label: option.label, value: String(i), disabled: option.disabled }))}
      onChange={value => { const choice = item.choices[Number(value)]; if (choice && !choice.pressed) void run(choice); }} />
  </div>;
  if ('field' in item) {
    const { value, placeholder, submit } = item.field;
    const edited = draft !== undefined && draft !== value;
    return <form className="browser-setting browser-home-field" onSubmit={async event => {
      event.preventDefault();
      if (edited && await run(submit, { value: draft })) setDraft(undefined);
    }}>
      <label htmlFor={id}>{item.label}</label>
      <div>
        <input id={id} type="url" inputMode="url" dir="ltr" spellCheck={false} autoCorrect="off" autoCapitalize="off"
          placeholder={placeholder} autoComplete="off" value={draft ?? value} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && edited) { event.stopPropagation(); event.preventDefault(); setDraft(undefined); }
          }} />
        {edited && <button className="primary" type="submit">{submit.label}</button>}
      </div>
    </form>;
  }
  if (item.input === 'switch') return <SettingSwitch label={item.label} checked={!!item.pressed} disabled={item.disabled}
    onChange={() => void run(item)} />;
  return <button type="button" className="browser-setting browser-setting-link" disabled={item.disabled}
    onClick={() => void run(item)}><bdi>{item.label}</bdi><Icon name="chevron-right" size={18} /></button>;
}

export function BrowserSettings({ preferences, selected, select, run, videoSettings }: {
  preferences: Preferences; selected: number; select(index: number): void; run: Execute; videoSettings?: ReactNode;
}) {
  const sections = [...preferences.sections];
  const video: Preferences['sections'][number] = { label: t('workspace:pictureEnhancement'), icon: 'shader', items: [] };
  if (videoSettings) sections.splice(sections.findIndex(item => item.icon === 'desktop') + 1, 0, video);
  const active = sections[selected] ?? sections[0];
  if (!active) return null;
  return <div className="browser-settings">
    <aside>
      <h1>{preferences.title}</h1>
      <nav aria-label={preferences.title}>
        {sections.map((section, index) => <button key={section.label}
          aria-current={section === active ? 'page' : undefined} type="button" onClick={event => {
            select(index);
            event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }}>
          {isIconName(section.icon) && <Icon name={section.icon} size={19} />}{section.label}
        </button>)}
      </nav>
    </aside>
    <div key={active.label} className="browser-setting-page">
      <h2 id={active.items.some(item => 'startup' in item) ? 'startup-heading' : undefined}>{active.label}</h2>
      <div className="browser-settings-list">
        {active === video ? videoSettings : active.items.map((item, index) => <Setting key={index} item={item} run={run} />)}
      </div>
    </div>
  </div>;
}
