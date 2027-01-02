import { useBackAction } from '@mediamanager/app-state/back-stack';
import { leaveConnectionStep, useConnectionForm } from '@mediamanager/app-state/connection-form';
import { adminErrorKey, useLibraryAdmin, useAdminExit } from '@mediamanager/app-state/admin';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { openSharedSockets } from '@mediamanager/app-state/realtime-sockets';
import { usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import { adminActionMessage, i18n } from '@mediamanager/i18n';
import { conflictSummary, schemaText, selectionSummary } from '@mediamanager/app-state/schema-fields';
import { localizeConnectionGuide, type SourceConnectionGuide, type UiSchemaField, type UiSchemaOption } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { AppState, ScrollView, TVFocusGuideView, useColorScheme, View } from 'react-native';
import { LayeredModal, Modal, type FocusButton } from './LocalizedModal';
import { ConnectionGuide, connectionReturnLabel, guideBack, type GuidePosition } from './ConnectionGuide';
import { ScopedTheme } from 'uniwind';
import { PluginFields } from './PluginFields';
import { Action, NavigationAction } from './Action';
import { FormScroll } from './FormScroll';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;

export function LibraryAdmin({ hub, slot, entry, close, insets, revision, guide }: {
  guide?: SourceConnectionGuide;
  revision?: number;
  hub: Hub; slot: ConnectionSlot; entry?: UiSchemaOption & { account?: true }; close(removed?: string): void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const systemTheme = useColorScheme();
  const t = useMessages();
  const appearance = usePreference(hub, 'admin_theme', systemTheme === 'light' ? 'light' : 'dark');
  const light = appearance.value === 'light';
  const admin = useLibraryAdmin(hub, slot.slotId, 'form', revision, entry, close);
  // tvOS presents the modal again after Menu. Keep the operation and its
  // current page above that boundary while the plugin handles the return.
  const assistance = useConnectionForm();
  const sockets = useMemo(() => openSharedSockets(hub, notice => {
    if (notice.slotId !== slot.slotId) return;
    if (notice.type === 'admin-update' || notice.type === 'connected') admin.invalidateLive();
  }), [hub, slot.slotId, admin.invalidateLive]);
  useEffect(() => () => sockets.replace([]), [sockets]);
  useEffect(() => {
    const active = (visible: boolean) => {
      admin.setForeground(visible);
      sockets.replace(visible ? hub.realtimeSlots().filter(item => item.slotId === slot.slotId)
        .map(item => ({ ...item, adminTopics: admin.liveTopic ? [admin.liveTopic] : [] })) : []);
    };
    const subscription = AppState.addEventListener('change', state => {
      active(state === 'active');
      if (state === 'active') admin.invalidateLive();
    });
    active(AppState.currentState === 'active');
    return () => subscription.remove();
  }, [hub, sockets, slot.slotId, admin.liveTopic, admin.setForeground, admin.invalidateLive]);
  useEffect(() => {
    if (AppState.currentState === 'background') admin.suspend();
    else if (AppState.currentState !== 'active') admin.dismiss();
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') assistance.clearSecrets();
      if (state === 'background') admin.suspend();
      else if (state !== 'active') admin.dismiss();
    });
    return () => sub.remove();
  }, [admin.disclosure, admin.dismiss, admin.suspend, assistance.clearSecrets]);
  const { selectedSection, selectSection } = admin;
  const locale = i18n.resolvedLanguage ?? 'en-US';
  const schema = admin.view?.schema;
  const pageTitle = (index: number) => {
    const page = (entry ? [entry, ...admin.trail] : admin.trail).at(index);
    return page && schemaText(schema, page.labelKey, page.label, locale);
  };
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const privateValue = (field: UiSchemaField, value: unknown) => conflictSummary(field, value, schema, locale);
  const label = (field: UiSchemaField) => schemaText(schema, field.labelKey, field.label, locale, field.textParameters);
  const exit = useAdminExit(admin, close, () => selectSection(undefined));
  const [reading, readGuide] = useState<GuidePosition>();
  const guideButton = useRef<FocusButton>(null);
  const previousTopic = useRef<FocusButton>(null);
  // Header Back replaces only the body. On tvOS Menu presents a new
  // controller, so also restore the topic after its focus system is ready.
  useEffect(() => {
    if (!reading?.previous) return;
    const frame = requestAnimationFrame(() => previousTopic.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [reading?.previous]);
  const instructions = useMemo(() => guide && localizeConnectionGuide(guide, locale), [guide, locale]);
  const leaveGuide = () => {
    if (assistance.active) leaveConnectionStep(assistance);
    else readGuide(current => current && guideBack(current));
  };
  const guideTitle = assistance.active ? assistance.form?.page?.title ?? t('library:connectionFlow')
    : instructions?.topics.find(row => row.id === reading?.topic)?.title ?? instructions?.title;
  const guideReturn = assistance.active ? connectionReturnLabel(assistance, t)
    : t('admin:back', { name: reading?.topic && instructions ? instructions.title : t('admin:root') });
  useBackAction('administration', reading ? leaveGuide : exit.back, admin.trail.length + 1);
  const reviewAction = useRef<FocusButton>(null);
  const pendingLink = useRef<FocusButton>(null);
  const sectionSaved = admin.saved && admin.dirty && !admin.conflict && !admin.busy && !exit.active;
  useEffect(() => {
    if (!sectionSaved) return;
    const frame = requestAnimationFrame(() => pendingLink.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [sectionSaved]);
  useEffect(() => {
    if (!admin.conflict || admin.conflict.unavailable || admin.busy) return;
    // Saving disables the form. Android can leave focus in its clipped
    // scroll view when the server returns a conflict instead of a success.
    const frame = requestAnimationFrame(() => reviewAction.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [admin.conflict, admin.busy]);
  return <ScopedTheme theme={light ? 'light' : 'dark'}><View className="flex-1 gap-4 bg-admin-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <NavigationAction light={light} label={admin.trail.length ? t('admin:back', { name: pageTitle(-2) ?? t('admin:root') }) : t('admin:library')}
        disabled={admin.busy} press={exit.back} />
      <Text accessibilityRole="header" className="flex-1 text-admin-ink text-4xl font-semibold" numberOfLines={1}>
        {pageTitle(-1) ?? t('admin:title')}</Text>
      {admin.cancellation ? <Action light={light} label={t('common:cancel')} disabled={admin.cancellation.requested} press={admin.cancelAction} />
        : admin.view && <Action light={light} label={t('catalog:refresh')} disabled={admin.busy || admin.dirty} press={admin.retryLoad} />}
      <Action light={light} label={t('admin:light')} checked={light} toggle press={() => appearance.update(light ? 'dark' : 'light')} />
      {admin.trail.length > 0 && <Action light={light} label={t('admin:library')} disabled={admin.busy} press={exit.library} />}
    </TVFocusGuideView>
    <Text className="text-admin-secondary text-xl">{slot.serverName}</Text>
    {appearance.failed && <Text accessibilityRole="alert" className="text-admin-ink">{t('common:preferenceError')}</Text>}
    {(admin.error || admin.result || admin.saved || (admin.busy && !admin.refreshing)) && <Text accessibilityLiveRegion="polite" className="text-admin-ink text-lg">
      {admin.error ? t(adminErrorKey(admin.error)) : admin.result ? adminActionMessage(admin.result)
        : admin.saved ? t(admin.dirty ? 'admin:partiallySaved' : 'admin:saved') : t('admin:loading')}
    </Text>}
    <FormScroll>
      {admin.error && (!admin.view || admin.conflict?.unavailable) && <Action light={light} label={t('common:retry')} press={admin.retryLoad} />}
      <View className="flex-row flex-wrap gap-2">{admin.pages?.map(page => <Action light={light} key={page.value} disabled={admin.busy}
        label={schemaText(schema, page.labelKey, page.label, locale)} press={() => exit.open(page)} />)}
        {!entry && !admin.trail.length && admin.view && instructions && <Action ref={guideButton} light={light} label={instructions.title}
          disabled={admin.busy} press={() => readGuide({ step: 0 })} />}
      </View>
      {section && <>
      <View className="flex-row flex-wrap gap-2">{schema && schema.sections.length > 1 && schema.sections.map(group => <Action light={light} key={group.id}
        label={schemaText(schema, group.titleKey, group.title, locale)} checked={group.id === section.id}
        disabled={admin.busy} press={() => selectSection(group.id)} />)}</View>
      {schema && <PluginFields key={admin.fieldKey} schema={schema} sectionId={section.id}
        scope={JSON.stringify([slot.slotId, admin.currentPage, section.id])} locale={locale} light={light}
        values={admin.draft} change={admin.setValue} busy={admin.busy || !!admin.conflict}
        refreshing={admin.refreshing && !admin.conflict} {...admin.fieldActions(section)} />}
      {admin.query && <View className="flex-row flex-wrap gap-2">
        <Action light={light} label={admin.query.applyLabel} disabled={admin.busy || !!admin.conflict} press={() => admin.applyQuery()} />
        <Action light={light} label={admin.query.resetLabel} disabled={admin.busy || !!admin.conflict} press={() => admin.applyQuery(true)} />
      </View>}
      </>}
    </FormScroll>
      {section && admin.dirty && <View className="gap-2 rounded-lg bg-admin-card p-3" style={{ maxHeight: '42%' }}>
        <Text className="text-admin-ink text-xl">{t('admin:review')}</Text>
        {!!admin.conflict?.locked.length && <Text className="text-admin-ink text-lg">{t('admin:locked')}</Text>}
        <ScrollView style={{ flexShrink: 1 }}>
          {admin.review.map(({ field, group }) => <View key={field.id}>
            {section.id !== group.id
              ? <Action ref={admin.pendingLink === field ? pendingLink : undefined} light={light} label={admin.actionInput(field.id)
                ? schemaText(schema, group.titleKey, group.title, locale) + ' · ' + label(field)
                : label(field)} press={() => selectSection(group.id)} />
              : <Text className="text-admin-ink text-lg">{label(field)}</Text>}
            {!admin.activeInput(field) && <Text className="text-admin-secondary text-lg">{t('admin:hidden')}</Text>}
            {!admin.conflict && admin.activeInput(field) && ['switch', 'select', 'multiselect'].includes(field.kind) &&
              <Text className="text-admin-secondary text-lg">{selectionSummary(field, admin.draft[field.id], schema, locale)}</Text>}
            {!admin.conflict && admin.activeInput(field) && !field.options?.length &&
              (field.kind === 'file-picker' || field.kind === 'directory-picker') &&
              <Text className="text-admin-secondary text-lg" style={{ writingDirection: 'ltr' }}>
                {admin.draft[field.id] ? privateValue(field, admin.draft[field.id])
                  : t(field.kind === 'file-picker' ? 'fields:noFile' : 'fields:noDirectory')}
              </Text>}
            {admin.conflict && !admin.conflict.unavailable && <View className="flex-row gap-3">
              <Text className="flex-1 text-admin-ink text-xl">{t('admin:server')}{' · '}{privateValue(field, admin.view!.values[field.id])}</Text>
              <Text className="flex-1 text-admin-ink text-xl">{t('admin:draft')}{' · '}{privateValue(field, admin.draft[field.id])}</Text>
            </View>}
          </View>)}
        </ScrollView>
        <View className="flex-row gap-3">
          {(admin.conflict ? !admin.conflict.unavailable : admin.showApply) &&
            <Action ref={reviewAction} light={light} primary preferred={!!admin.conflict} disabled={admin.busy || !admin.conflict && !changed.length}
              label={t(admin.conflict ? 'admin:confirmDraft' : admin.pendingLink ? 'admin:applySection' : 'admin:apply')}
              press={admin.conflict ? admin.confirmDraft : () => void admin.save(section)} />}
          <Action light={light} disabled={admin.busy} label={t('admin:discard')} press={admin.discard} />
        </View>
      </View>}
    {instructions && <LayeredModal visible={!!reading} onRequestClose={leaveGuide} returnFocus={guideButton}
      onShow={() => previousTopic.current?.requestTVFocus?.()}>
      {reading && <View className="flex-1 gap-4 bg-admin-canvas" style={insets}>
        <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <NavigationAction light={light} label={guideReturn} press={leaveGuide} />
          <Text accessibilityRole="header" className="flex-1 text-admin-ink text-4xl font-semibold">
            {guideTitle}
          </Text>
        </TVFocusGuideView>
        <ConnectionGuide flow={assistance} light={light} guide={instructions} reading={reading} readGuide={readGuide} returnTopic={previousTopic}
          hub={hub} pluginId={slot.pluginId} slot={slot} revision={admin.view?.revision} locale={locale} />
      </View>}
    </LayeredModal>}
    {(exit.active || admin.disclosure) && <Modal transparent onRequestClose={admin.disclosure ? admin.dismiss : exit.stay} visible>
      <View className="flex-1 items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.72)' }}>
        <TVFocusGuideView autoFocus trapFocusDown trapFocusUp trapFocusLeft trapFocusRight
          style={{ padding: 32, gap: 20, width: '66%', borderRadius: 24, backgroundColor: light ? '#fff' : '#141416' }}>
          <Text accessibilityRole="header" className="text-3xl" style={{ color: light ? '#0a0a0a' : 'white' }}>
            {admin.disclosure ? adminActionMessage(admin.disclosure) : t('admin:leave')}</Text>
          {admin.disclosure ? <>
            <Text selectable className="text-xl" style={{ color: light ? '#0a0a0a' : 'white', writingDirection: 'ltr' }}>{admin.disclosure.secret}</Text>
            <Action preferred light={light} label={t('common:close')} press={admin.dismiss} />
          </> : <>
          <Text className="text-xl" style={{ color: light ? '#0a0a0a' : 'white' }}>
            {t(!exit.deciding || admin.busy ? 'admin:loading' : exit.canApply ? 'admin:leaveBody' : 'admin:checkDraft')}</Text>
          <Action preferred light={light} label={t('admin:stay')} disabled={!exit.deciding} press={exit.stay} />
          <Action primary light={light} label={t('admin:apply')} disabled={!exit.canApply} press={exit.apply} />
          <Action light={light} label={t('admin:discard')} disabled={!exit.deciding || admin.busy} press={exit.discard} />
          </>}
        </TVFocusGuideView>
      </View>
    </Modal>}
  </View></ScopedTheme>;
}
