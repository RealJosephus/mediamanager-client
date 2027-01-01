import { useWindowAppearance } from './window-appearance';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { Confirmation, Modal } from './modal';
import { adminErrorKey, useLibraryAdmin, useAdminExit } from '@mediamanager/app-state/admin';
import { conflictSummary, schemaText, selectionSummary } from '@mediamanager/app-state/schema-fields';
import { resolveSchemaText, type SourceAdminFormats, type SourceConnectionGuide, type UiSchemaField, type UiSchemaOption } from '@mediamanager/plugin-sdk';
import { useMessages } from '@mediamanager/i18n/react';
import { adminActionMessage } from '@mediamanager/i18n';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ConnectionGuide } from './connection-guide';
import { ConnectionModal } from './server-login';
import { useConnectionForm } from '@mediamanager/app-state/connection-form';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { PluginFields } from './plugin-fields';
import { AdminDocument } from './admin-document';
import { BrandScopeCapsule } from './shell-bar';
import './library-admin.css';

type Source = ReturnType<typeof openLibrarySource>;

export default function LibraryAdmin({ source, slot, locale, revision, entry, guide, close }: {
  guide?: SourceConnectionGuide;
  source: Source; slot: ConnectionSlot; locale: string; revision?: number; entry?: UiSchemaOption & { account?: true }; close(removed?: string): void;
}) {
  const host = useMemo(() => ({
    loadAdminView: (id: string, page?: string, presentation?: 'form', formats?: SourceAdminFormats, scope?: 'account',
      query?: Readonly<Record<string, unknown>>) => source.call('loadAdminView', id, page, presentation, formats, scope, query),
    previewAdminView: (id: string, revision: string, selection: Readonly<Record<string, unknown>>) =>
      source.call('previewAdminView', id, revision, selection),
    saveAdminView: (id: string, revision: string, changes: Readonly<Record<string, unknown>>) =>
      source.call('saveAdminView', id, revision, changes),
    browseAdminDirectory: (id: string, revision: string, field: string, parent?: string) =>
      source.call('browseAdminDirectory', id, revision, field, parent),
    readAdminImage: (id: string, revision: string, field: string) => source.call('readAdminImage', id, revision, field),
    performAdminAction: (id: string, revision: string, action: string, values: Readonly<Record<string, unknown>>) =>
      source.call('performAdminAction', id, revision, action, values),
    cancelAdminAction: (id: string, revision: string, action: string) => source.call('cancelAdminAction', id, revision, action),
  }), [source]);
  const admin = useLibraryAdmin(host, slot.slotId, undefined, revision, entry, close);
  useEffect(() => {
    const leave = () => {
      admin.setForeground(false);
      admin.suspend();
    };
    const changed = () => {
      if (window.document.hidden) return leave();
      admin.setForeground(true);
      admin.invalidateLive();
    };
    if (window.document.hidden) leave();
    else admin.setForeground(true);
    window.document.addEventListener('visibilitychange', changed);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', changed);
    return () => {
      window.document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', changed);
    };
  }, [admin.setForeground, admin.invalidateLive, admin.suspend]);
  useEffect(() => {
    if (admin.liveTopic) return source.watchAdmin(slot.slotId, admin.liveTopic, admin.invalidateLive);
  }, [source, slot.slotId, admin.liveTopic, admin.invalidateLive]);
  const t = useMessages();
  useWindowAppearance('canvas');
  const { selectedSection, selectSection: setSelectedSection } = admin;
  const exit = useAdminExit(admin, close, () => setSelectedSection(undefined));
  const [reading, readGuide] = useState<{ topic?: string }>();
  const assistance = useConnectionForm();
  const leaveGuide = () => readGuide(reading?.topic ? {} : undefined);
  useBackAction('administration', exit.back, admin.trail.length + 1);
  useEffect(() => {
    if (!admin.dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [admin.dirty]);
  const schema = admin.view?.schema;
  const pageTitle = (index: number) => {
    const page = (entry ? [entry, ...admin.trail] : admin.trail).at(index);
    return page && schemaText(schema, page.labelKey, page.label, locale);
  };
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const pendingLink = useRef<HTMLButtonElement>(null);
  const sectionSaved = admin.saved && admin.dirty && !admin.conflict && !admin.busy && !exit.active;
  useLayoutEffect(() => {
    // Applying a section removes its button. Respect a user who already
    // moved on while the provider was confirming the write.
    const active = window.document.activeElement;
    if (sectionSaved && (!active || active === window.document.body || active.matches(':disabled'))) pendingLink.current?.focus();
  }, [sectionSaved]);
  const changes = section ? admin.changes(section) : {};
  const text = (field: UiSchemaField) => schemaText(schema, field.labelKey, field.label, locale, field.textParameters);
  const title = pageTitle(-1) ?? t('admin:title');
  const disabled = admin.busy || !!admin.conflict;
  const document = admin.view?.document;
  const summary = (field: UiSchemaField, value: unknown) =>
    document ? t('admin:private') : conflictSummary(field, value, schema, locale);
  return <section className="server-library admin-panel">
    <header className="mm-topbar admin-topbar">
      <BrandScopeCapsule scopeLabel={slot.serverName} onStartHub={exit.library} />
      <div className="mm-topbar-end">
        <button type="button" className="mm-pill-btn" disabled={admin.busy} onClick={exit.library}>{t('admin:library')}</button>
      </div>
    </header>
    <div className="admin-container">
    <div className="library-heading">
      <div><h1>{title}</h1><p dir="auto">{slot.serverName}</p></div>
      {admin.cancellation ? <button className="secondary" type="button" disabled={admin.cancellation.requested}
        onClick={admin.cancelAction}>{t('common:cancel')}</button> : admin.view && !document && <button className="secondary" type="button" disabled={admin.busy || admin.dirty}
        onClick={admin.retryLoad}>{t('catalog:refresh')}</button>}
    </div>
    {admin.error && <div role="alert" className="admin-error">
      <p>{t(adminErrorKey(admin.error))}</p>
      {(!admin.view || admin.conflict?.unavailable) && <button className="secondary" disabled={admin.busy}
        onClick={admin.retryLoad}>{t('common:retry')}</button>}
    </div>}
    {admin.result && <p role={admin.result.outcome === 'blocked' ? 'alert' : 'status'}>{adminActionMessage(admin.result)}</p>}
    {admin.saved && !admin.dirty && <p role="status">{t('admin:saved')}</p>}
    {admin.disclosure && <Modal title={adminActionMessage(admin.disclosure)} onCancel={admin.dismiss} navigation={{ icon: 'close' }}>
      <code className="admin-disclosure" dir="ltr">{admin.disclosure.secret}</code>
    </Modal>}
    {reading && guide && <ConnectionModal flow={assistance} title={slot.serverName}
      navigation={{ icon: 'back' }} onCancel={leaveGuide}>
      <ConnectionGuide flow={assistance} guide={guide} locale={locale} topicId={reading.topic}
        pluginId={slot.pluginId} source={source} slot={slot} revision={admin.view?.revision}
        select={topic => readGuide({ topic })} close={() => readGuide(undefined)} />
    </ConnectionModal>}
    {admin.busy && !admin.refreshing && <p role="status">{t('admin:loading')}</p>}
    <div className="admin-columns">
      <nav aria-label={t(entry?.account ? 'home:myAccount' : 'admin:pages')} className="admin-tree">
        {admin.trail.length > 0 && <button className="secondary" type="button" disabled={admin.busy} onClick={exit.back}>
          {t('admin:back', { name: pageTitle(-2) ?? t('admin:root') })}</button>}
        {schema && section && schema.sections.length > 1 && <>
          <div className="admin-sections">
            {schema.sections.map(group => <button key={group.id} type="button" aria-current={section.id === group.id ? 'page' : undefined}
              disabled={admin.busy} onClick={() => setSelectedSection(group.id)}>
              {schemaText(schema, group.titleKey, group.title, locale)}
              {admin.modified(group).length > 0 && <span className="admin-dot" aria-hidden="true" />}
            </button>)}
          </div>
          <div className="admin-picker"><ChoiceMenu<string> label={t('admin:section')} choices={schema.sections.map(group => ({
            value: group.id, label: schemaText(schema, group.titleKey, group.title, locale),
          }))} value={section.id} disabled={admin.busy} onChange={setSelectedSection} /></div>
        </>}
        {admin.pages?.map(page => <button key={page.value} type="button" disabled={admin.busy} onClick={() => exit.open(page)}>
          {schemaText(schema, page.labelKey, page.label, locale)}</button>)}
        {!entry && !admin.trail.length && admin.view && guide && <button type="button" disabled={admin.busy}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); readGuide({}); }}>
          {resolveSchemaText(guide, 'title', guide.title, locale)}</button>}
      </nav>
      <div className="admin-body">
        {schema && section && (document
          ? <AdminDocument key={admin.view!.revision} editor={document} value={admin.view!.values[document.valueField]}
            save={admin.saveDocument} disabled={disabled || admin.dirty}
            resource={(reference, kind) => admin.guard(source.call('readAdminResource', slot.slotId, admin.view!.revision, reference, kind))} />
          : <div className="admin-fields">
            <h2>{schemaText(schema, section.titleKey, section.title, locale)}</h2>
            <PluginFields key={admin.fieldKey} schema={schema}
            sectionId={section.id} locale={locale} scope={JSON.stringify([slot.slotId, admin.currentPage, section.id])}
              values={admin.draft} change={admin.setValue} busy={disabled} {...admin.fieldActions(section)} />
            {admin.query && <div className="admin-query-actions">
              <button type="button" disabled={disabled} onClick={() => admin.applyQuery()}>{admin.query.applyLabel}</button>
              <button type="button" disabled={disabled} onClick={() => admin.applyQuery(true)}>{admin.query.resetLabel}</button>
            </div>}
          </div>)}
        {section && admin.dirty && <div className="schema-status-card admin-save-bar" role="region" aria-label={t('admin:review')}>
          <strong>{t('admin:review')}</strong>
          {admin.saved && <p role="status">{t('admin:partiallySaved')}</p>}
          {!!admin.conflict?.locked.length && <p>{t('admin:locked')}</p>}
          <ul>{admin.review.map(({ group, field }) => <li key={field.id}>
            {group.id === section.id ? <b>{text(field)}</b> :
              <button type="button" ref={admin.pendingLink === field ? pendingLink : undefined} onClick={() => setSelectedSection(group.id)}>
                {admin.actionInput(field.id) && <>{schemaText(schema, group.titleKey, group.title, locale)} · </>}{text(field)}
              </button>}
            {!admin.activeInput(field) && <p>{t('admin:hidden')}</p>}
            {!admin.conflict && !document && admin.activeInput(field) &&
              <bdi className="admin-choice-summary">{selectionSummary(field, admin.draft[field.id], schema, locale)}</bdi>}
            {field.kind === 'secret' && <span> · {t('admin:changed')}</span>}
            {admin.conflict && !admin.conflict.unavailable && field.kind !== 'secret' && <div className="admin-compare">
              <div>{t('admin:server')}<bdi>{summary(field, admin.view!.values[field.id])}</bdi></div>
              <div>{t('admin:draft')}<bdi>{summary(field, admin.draft[field.id])}</bdi></div>
            </div>}
          </li>)}</ul>
          <div className="library-detail-actions">
            {admin.conflict && !admin.conflict.unavailable && <button type="button" className="primary" disabled={admin.busy}
              onClick={admin.confirmDraft}>{t('admin:confirmDraft')}</button>}
            {!admin.conflict && admin.showApply &&
              <button type="button" className="primary" disabled={admin.busy || !Object.keys(changes).length}
              onClick={() => void admin.save(section)}>
                {t(admin.pendingLink ? 'admin:applySection' : 'admin:apply')}
              </button>}
            <button type="button" className="secondary" disabled={admin.busy} onClick={admin.discard}>{t('admin:discard')}</button>
          </div>
        </div>}
      </div>
    </div>
    {exit.active && <Confirmation title={t('admin:leave')} onCancel={exit.stay} busy={!exit.deciding} cancelLabel={t('admin:stay')}
      alternative={{ label: t('admin:discard'), danger: true, disabled: admin.busy, run: exit.discard }}
      action={{ label: t('admin:apply'), disabled: !exit.canApply, run: exit.apply }}>
      <p>{t('admin:leaveBody')}</p>
      {!exit.deciding || admin.busy ? <p role="status">{t('admin:loading')}</p>
        : !exit.canApply && <p>{t('admin:checkDraft')}</p>}
    </Confirmation>}
    </div>
  </section>;
}
