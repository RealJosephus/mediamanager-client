import { useBackAction } from '@mediamanager/app-state/back-stack';
import { adminErrorKey, useLibraryAdmin, useAdminExit } from '@mediamanager/app-state/admin';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { createRealtimeSockets } from '@mediamanager/app-state/realtime-sockets';
import { usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import { adminActionMessage, i18n } from '@mediamanager/i18n';
import { recordListSummary, schemaText } from '@mediamanager/app-state/schema-fields';
import type { UiSchemaField, UiSchemaOption } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { Text } from './LocalizedText';
import { AppState, ScrollView, TVFocusGuideView, useColorScheme, View } from 'react-native';
import { Modal } from './LocalizedModal';
import { ScopedTheme } from 'uniwind';
import { PluginFields } from './PluginFields';
import { Action, NavigationAction, actionListContent } from './Action';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;

export function LibraryAdmin({ hub, slot, entry, close, insets }: {
  hub: Hub; slot: ConnectionSlot; entry?: UiSchemaOption & { account?: true }; close(): void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const systemTheme = useColorScheme();
  const t = useMessages();
  const appearance = usePreference(hub, 'admin_theme', systemTheme === 'light' ? 'light' : 'dark');
  const light = appearance.value === 'light';
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const sockets = createRealtimeSockets(notice => {
      if (notice.type === 'configuration-changed' && notice.slotId === slot.slotId) setRevision(current => current + 1);
    });
    const resume = () => sockets.replace(hub.realtimeSlots().filter(item => item.slotId === slot.slotId));
    const subscription = AppState.addEventListener('change', state => state === 'active' ? resume() : sockets.replace([]));
    resume();
    return () => { subscription.remove(); sockets.replace([]); };
  }, [hub, slot.slotId]);
  const admin = useLibraryAdmin(hub, slot.slotId, 'form', revision, entry);
  useEffect(() => {
    if (AppState.currentState === 'background') admin.suspend();
    else if (AppState.currentState !== 'active') admin.dismiss();
    const sub = AppState.addEventListener('change', state => {
      if (state === 'background') admin.suspend();
      else if (state !== 'active') admin.dismiss();
    });
    return () => sub.remove();
  }, [admin.disclosure, admin.dismiss, admin.suspend]);
  const { selectedSection, selectSection } = admin;
  const locale = i18n.resolvedLanguage ?? 'en-US';
  const schema = admin.view?.schema;
  const pageTitle = (index: number) => {
    const page = (entry ? [entry, ...admin.trail] : admin.trail).at(index);
    return page && schemaText(schema, page.labelKey, page.label, locale);
  };
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const review = schema?.sections.flatMap(group => admin.modified(group).map(field => ({ field, group }))) ?? [];
  const privateValue = (field: UiSchemaField, value: unknown) => {
    if (['secret', 'key-value-table', 'rule-io'].includes(field.kind)) return t('admin:private');
    if (field.kind === 'record-list') return recordListSummary(field, value, schema, locale);
    if (typeof value === 'boolean') return t(value ? 'common:on' : 'common:off');
    if (field.options && (field.kind === 'select' || field.kind === 'multiselect')) {
      return field.options.filter(item => Array.isArray(value) ? value.includes(item.value) : value === item.value)
        .map(item => schemaText(schema, item.labelKey, item.label, locale)).join(', ') || '—';
    }
    return typeof value === 'string' ? value : JSON.stringify(value) ?? '—';
  };
  const label = (field: UiSchemaField) => schemaText(schema, field.labelKey, field.label, locale, field.textParameters);
  const exit = useAdminExit(admin, close, () => selectSection(undefined));
  useBackAction('administration', exit.back, admin.trail.length + 1);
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
    {(admin.error || admin.result || admin.busy) && <Text accessibilityLiveRegion="polite" className="text-admin-ink text-lg">
      {admin.error ? t(adminErrorKey(admin.error)) : admin.result ? adminActionMessage(admin.result) : t('admin:loading')}
    </Text>}
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={actionListContent}>
      {admin.error && (!admin.view || admin.conflict?.unavailable) && <Action light={light} label={t('common:retry')} press={admin.retryLoad} />}
      <View className="flex-row flex-wrap gap-2">{admin.pages?.map(page => <Action light={light} key={page.value} disabled={admin.busy}
        label={schemaText(schema, page.labelKey, page.label, locale)} press={() => exit.open(page)} />)}</View>
      {section && <>
      <View className="flex-row flex-wrap gap-2">{schema && schema.sections.length > 1 && schema.sections.map(group => <Action light={light} key={group.id}
        label={schemaText(schema, group.titleKey, group.title, locale)} checked={group.id === section.id}
        disabled={admin.busy} press={() => selectSection(group.id)} />)}</View>
      {schema && <PluginFields key={admin.view!.revision + ':' + section.id} schema={schema} sectionId={section.id}
        scope={JSON.stringify([slot.slotId, admin.currentPage, section.id])} locale={locale} light={light}
        values={admin.draft} change={admin.setValue} busy={admin.busy || !!admin.conflict} {...admin.fieldActions(section)} />}
      </>}
    </ScrollView>
      {section && admin.dirty && <View className="gap-2 rounded-lg bg-admin-card p-3" style={{ maxHeight: '42%' }}>
        <Text className="text-admin-ink text-xl">{t('admin:review')}</Text>
        {!!admin.conflict?.locked.length && <Text className="text-admin-ink text-lg">{t('admin:locked')}</Text>}
        <ScrollView style={{ flexShrink: 1 }}>
          {review.map(({ field, group }) => <View key={field.id}>
            {section.id !== group.id
              ? <Action light={light} label={admin.actionInput(field.id)
                ? schemaText(schema, group.titleKey, group.title, locale) + ' · ' + label(field)
                : label(field)} press={() => selectSection(group.id)} />
              : <Text className="text-admin-ink text-lg">{label(field)}</Text>}
            {!admin.activeInput(field) && <Text className="text-admin-secondary text-lg">{t('admin:hidden')}</Text>}
            {admin.conflict && !admin.conflict.unavailable && <View className="flex-row gap-3">
              <Text className="flex-1 text-admin-ink text-xl">{t('admin:server')}{' · '}{privateValue(field, admin.view!.values[field.id])}</Text>
              <Text className="flex-1 text-admin-ink text-xl">{t('admin:draft')}{' · '}{privateValue(field, admin.draft[field.id])}</Text>
            </View>}
          </View>)}
        </ScrollView>
        <View className="flex-row gap-3">
          {admin.conflict && !admin.conflict.unavailable && <Action light={light} primary disabled={admin.busy}
            label={t('admin:confirmDraft')} press={admin.confirmDraft} />}
          {!admin.conflict && section.fields.some(field => admin.view?.editableFields?.includes(field.id)) &&
            <Action light={light} primary disabled={admin.busy || !changed.length} label={t('admin:apply')}
            press={() => void admin.save(section)} />}
          <Action light={light} disabled={admin.busy} label={t('admin:discard')} press={admin.discard} />
        </View>
      </View>}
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
