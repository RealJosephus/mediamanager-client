import type { WorkspaceChrome } from '@mediamanager/plugin-sdk';
import { isIconName } from '@mediamanager/design-tokens';
import { useId, useState, type ReactNode } from 'react';
import { message as t } from '@mediamanager/i18n';
import { Icon } from './icon';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import type { Execute } from './workspace-chrome';
import './browser-settings.css';
import { WebsiteLanguageSettings } from './website-languages';

type Preferences = NonNullable<WorkspaceChrome['preferences']>;
type Item = Preferences['sections'][number]['items'][number];

function Setting({ item, run }: { item: Item; run: Execute }) {
  const id = useId();
  const [draft, setDraft] = useState<string>();
  if ('languages' in item) return <WebsiteLanguageSettings {...item} run={run} />;
  if ('choices' in item) return <div className="browser-setting">
    <span>{item.label}</span>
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
      <h2>{active.label}</h2>
      <div className="browser-settings-list">
        {active === video ? videoSettings : active.items.map((item, index) => <Setting key={index} item={item} run={run} />)}
      </div>
    </div>
  </div>;
}
