import type { WorkspaceAction, WorkspaceControls } from '@mediamanager/plugin-sdk';
import { useState } from 'react';
import { Icon } from './icon';
import { SettingSwitch } from './selection-controls';
import type { Execute } from './workspace-chrome';

type Panel = NonNullable<WorkspaceControls['panel']>;

export function WorkspaceFilters({ panel, run }: { panel: Panel; run: Execute }) {
  const [expanded, setExpanded] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const form = panel.forms?.[0], field = form?.fields[0];
  const initial = field?.value ?? '';
  const edited = draft !== undefined && draft !== initial;
  const [master, refresh] = panel.actions;
  function control(action: WorkspaceAction, title?: string) {
    return action.input === 'switch' ?
      <SettingSwitch label={action.label} hideLabel={title !== undefined} checked={!!action.pressed} disabled={action.disabled || saving}
        onChange={() => void run(action)} /> :
      <button className="secondary" type="button" disabled={saving || action.disabled}
        aria-label={title ? action.label + ' · ' + title : action.label} onClick={() => void run(action)}>{action.label}</button>;
  }
  return <div className="filter-settings" data-edited={edited || undefined}>
    <div>{master && control(master)}</div>
    <div className="filter-subheading"><span>{panel.filterLists}</span>{refresh && control(refresh)}</div>
    {panel.rows.map(row => {
      const open = expanded === row.key;
      const [primary, remove] = row.actions;
      const editor = row.key === 'user';
      if (row.key === 'error') return <p role="status" key={row.key}>{row.title}</p>;
      return <div key={row.key}>
        <div className="filter-option">
          <button type="button" className="filter-details" aria-expanded={open}
            onClick={() => setExpanded(open ? undefined : row.key)}>
            <Icon name="chevron-right" size={16} />
            <span><bdi>{row.title}</bdi>{row.detail && <small>{row.detail}</small>}</span>
          </button>
          {primary && control(primary, row.title)}
        </div>
        {open && !editor && <div className="filter-notes">
          <bdi>{row.notes}</bdi>{remove && control(remove, row.title)}
        </div>}
        {editor && open && field && form && <form onSubmit={async event => {
          event.preventDefault();
          if (!edited || saving) return;
          setSaving(true);
          try { if (await run(form.submit, { [field.name]: draft })) setDraft(undefined); }
          finally { setSaving(false); }
        }}>
          <textarea dir="ltr" spellCheck={false} autoCorrect="off" autoCapitalize="off" aria-label={field.label}
            placeholder={'||ads.example.org^\nexample.org##.sponsored'} value={draft ?? initial} readOnly={saving}
            onChange={event => setDraft(event.currentTarget.value)} />
          <button className="primary workspace-submit" type="submit"
            disabled={!edited || saving || form.submit.disabled}>{form.submit.label}</button>
        </form>}
      </div>;
    })}
  </div>;
}
