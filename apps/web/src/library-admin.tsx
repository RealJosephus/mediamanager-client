import { adminErrorMessage, useLibraryAdmin } from '@mediamanager/app-state/admin';
import { resolveSchemaText, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { useMemo, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { PluginFields } from './plugin-fields';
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
    browseAdminDirectory: (id: string, revision: string, field: string, parent?: string) =>
      source.call('browseAdminDirectory', id, revision, field, parent),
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
  const schema = admin.view?.schema;
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const text = (field: UiSchemaField) => resolveSchemaText(schema, field.labelKey, field.label, locale);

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
      onClick={() => { setSelectedSection(undefined); admin.parentPage(); }}>
      Back to {admin.trail.at(-2)?.label ?? 'server administration'}</button>}
    {!!admin.pages?.length && <nav aria-label="Administration pages" className="library-detail-actions">
      {admin.pages.map(page => <button key={page.value} type="button" className="secondary" disabled={admin.busy || admin.dirty}
        onClick={() => { setSelectedSection(undefined); admin.openPage(page); }}>
        {resolveSchemaText(schema, page.labelKey, page.label, locale)}</button>)}
    </nav>}
    {schema && section && <>
      {schema.sections.length > 1 && <ChoiceMenu label="Settings section" choices={schema.sections.map(group => ({
        value: group.id, label: resolveSchemaText(schema, group.titleKey, group.title, locale),
      }))} value={section.id} disabled={admin.busy} onChange={id => { setSelectedSection(id); }} />}
      {admin.view?.document
        ? <AdminDocument key={admin.view.revision} editor={admin.view.document} value={admin.view.values[admin.view.document.valueField]} save={admin.saveDocument}
          resource={(reference, kind) => source.call('readAdminResource', slot.slotId, admin.view!.revision, reference, kind)} />
        : <div className="admin-fields"><PluginFields key={admin.view!.revision + ':' + section.id} schema={schema}
          sectionId={section.id} locale={locale} scope={JSON.stringify([slot.slotId, admin.trail.at(-1)?.value, section.id])}
          values={admin.draft} change={admin.setValue} busy={admin.busy} {...admin.fieldActions(section)} /></div>}
      {changed.length > 0 && <div className="schema-status-card admin-save-bar" role="region" aria-label="Review changes">
        <strong>Review changes</strong>
        <ul>{section.fields.filter(field => changed.includes(field.id)).map(field => <li key={field.id}>{text(field)}</li>)}</ul>
        <div className="library-detail-actions">
          <button type="button" className="primary" disabled={admin.busy} onClick={() => void admin.save(section)}>Apply changes</button>
          <button type="button" className="secondary" disabled={admin.busy} onClick={admin.discard}>Discard all changes</button>
        </div>
      </div>}
    </>}
  </section>;
}
