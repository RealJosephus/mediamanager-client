import { adminErrorMessage, pathRules, useLibraryAdmin } from '@mediamanager/app-state/admin';
import { resolveSchemaText, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { useMemo, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { AdminDocument } from './admin-document';
import './library-admin.css';

type Source = ReturnType<typeof openLibrarySource>;

export default function LibraryAdmin({ source, slot, locale, close }: {
  source: Source; slot: ConnectionSlot; locale: string; close(): void;
}) {
  const host = useMemo(() => ({
    loadAdminView: (id: string, page?: string) => source.call('loadAdminView', id, page),
    saveAdminView: (id: string, revision: string, changes: Readonly<Record<string, unknown>>) =>
      source.call('saveAdminView', id, revision, changes),
    performAdminAction: (id: string, revision: string, action: string, values: Readonly<Record<string, unknown>>) =>
      source.call('performAdminAction', id, revision, action, values),
  }), [source]);
  const admin = useLibraryAdmin(host, slot.slotId);
  const [light, setLight] = useState(() => {
    try {
      const saved = localStorage.getItem('admin-theme');
      if (saved === 'light' || saved === 'dark') return saved === 'light';
    } catch { /* Storage is optional in private windows. */ }
    return matchMedia('(prefers-color-scheme: light)').matches;
  });
  function changeTheme(next: boolean) {
    setLight(next);
    try { localStorage.setItem('admin-theme', next ? 'light' : 'dark'); } catch { /* Keep the window preference. */ }
  }
  const [selectedSection, setSelectedSection] = useState<string>();
  const [confirmation, setConfirmation] = useState<UiSchemaField>();
  const schema = admin.view?.schema;
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const text = (field: UiSchemaField) => resolveSchemaText(schema, field.labelKey, field.label, locale);

  function render(field: UiSchemaField) {
    const value = admin.draft[field.id];
    const label = text(field);
    const set = (next: unknown) => admin.setValue(field.id, next);
    const choices = field.options?.map(option => ({
      value: option.value, label: resolveSchemaText(schema, option.labelKey, option.label, locale),
    })) ?? [];
    switch (field.kind) {
      case 'status-card':
        return <div key={field.id} className="schema-status-card">
          <strong>{label}</strong><span className="admin-note">{String(value ?? '')}</span>
        </div>;
      case 'danger-action':
        return <button key={field.id} type="button" className="secondary" disabled={admin.busy}
          onClick={() => setConfirmation(field)}>{label}</button>;
      case 'select':
        return <ChoiceMenu key={field.id} label={label} choices={choices} value={typeof value === 'string' ? value : undefined}
          disabled={admin.busy} onChange={set} />;
      case 'switch':
        return <SettingSwitch key={field.id} label={label} checked={value === true} disabled={admin.busy} onChange={set} />;
      case 'rule-io':
        return <label key={field.id}>{label}<textarea className="schema-textarea" rows={4} value={String(value ?? '')}
          disabled={admin.busy} onChange={event => set(event.target.value)} /></label>;
      case 'path-rules': {
        const rules = pathRules(value);
        const defaultValue = choices[0]?.value;
        return <fieldset key={field.id} className="admin-path-rules" disabled={admin.busy}>
          <legend>{label}</legend>
          {rules.map((rule, index) => <div key={index} className="admin-path-rule">
            <label>Path prefix<input value={rule.path} onChange={event => {
              const path = event.target.value;
              set(rules.map((row, i) => i === index ? { ...row, path } : row));
            }} /></label>
            <ChoiceMenu label="Delivery method" choices={choices} value={rule.value} disabled={admin.busy}
              onChange={value => set(rules.map((row, i) => i === index ? { ...row, value } : row))} />
            <button type="button" className="secondary" onClick={() => set(rules.filter((_, i) => i !== index))}>Remove rule</button>
          </div>)}
          {defaultValue && <button type="button" className="secondary"
            onClick={() => set([...rules, { path: '', value: defaultValue }])}>Add rule</button>}
        </fieldset>;
      }
      default:
        return <label key={field.id}>{label}<input type={field.kind === 'number' ? 'number' : field.kind === 'secret' ? 'password' : 'text'}
          value={typeof value === 'string' || typeof value === 'number' ? value : ''} disabled={admin.busy}
          onChange={event => set(field.kind === 'number' ? event.target.valueAsNumber : event.target.value)} /></label>;
    }
  }

  return <section className="server-library admin-panel" data-theme={light ? 'light' : 'dark'}>
    <div className="library-heading">
      <h1>{admin.trail.at(-1)?.label ?? 'Server administration'}</h1>
      <div className="library-detail-actions">
        <SettingSwitch label="Light appearance" checked={light} onChange={changeTheme} />
        <button type="button" className="secondary" disabled={admin.busy || admin.dirty} onClick={close}>Back to library</button>
      </div>
    </div>
    <p dir="auto">{slot.serverName}</p>
    {admin.error && <p role="alert">{adminErrorMessage(admin.error)}</p>}
    {admin.result && <p role={admin.result.outcome === 'blocked' ? 'alert' : 'status'}>{admin.result.message}</p>}
    {admin.busy && <p role="status">Waiting for the server…</p>}
    {admin.trail.length > 0 && <button className="secondary" type="button" disabled={admin.busy || admin.dirty}
      onClick={() => { setSelectedSection(undefined); setConfirmation(undefined); admin.parentPage(); }}>
      Back to {admin.trail.at(-2)?.label ?? 'server administration'}</button>}
    {!!admin.view?.pages?.length && <nav aria-label="Administration pages" className="library-detail-actions">
      {admin.view.pages.map(page => <button key={page.value} type="button" className="secondary" disabled={admin.busy || admin.dirty}
        onClick={() => { setSelectedSection(undefined); setConfirmation(undefined); admin.openPage(page); }}>
        {resolveSchemaText(schema, page.labelKey, page.label, locale)}</button>)}
    </nav>}
    {schema && section && <>
      {schema.sections.length > 1 && <ChoiceMenu label="Settings section" choices={schema.sections.map(group => ({
        value: group.id, label: resolveSchemaText(schema, group.titleKey, group.title, locale),
      }))} value={section.id} disabled={admin.busy} onChange={id => { setSelectedSection(id); setConfirmation(undefined); }} />}
      {admin.view?.document
        ? <AdminDocument key={admin.view.revision} editor={admin.view.document} value={admin.view.values[admin.view.document.valueField]} save={admin.saveDocument}
          resource={(reference, kind) => source.call('readAdminResource', slot.slotId, admin.view!.revision, reference, kind)} />
        : <div className="admin-fields">{section.fields.map(render)}</div>}
      {changed.length > 0 && <div className="schema-status-card admin-save-bar" role="region" aria-label="Review changes">
        <strong>Review changes</strong>
        <ul>{section.fields.filter(field => changed.includes(field.id)).map(field => <li key={field.id}>{text(field)}</li>)}</ul>
        <div className="library-detail-actions">
          <button type="button" className="primary" disabled={admin.busy} onClick={() => void admin.save(section)}>Apply changes</button>
          <button type="button" className="secondary" disabled={admin.busy} onClick={admin.discard}>Discard all changes</button>
        </div>
      </div>}
      {confirmation && <section className="schema-status-card" role="alertdialog" aria-label={text(confirmation)}>
        <p>{resolveSchemaText(schema, confirmation.confirmMessageKey, confirmation.confirmMessage ?? '', locale)}</p>
        <div className="library-detail-actions">
          <button type="button" className="secondary" autoFocus onClick={() => setConfirmation(undefined)}>Cancel</button>
          <button type="button" className="primary" onClick={() => {
            setConfirmation(undefined);
            void admin.act(section, confirmation.id);
          }}>{text(confirmation)}</button>
        </div>
      </section>}
    </>}
  </section>;
}
