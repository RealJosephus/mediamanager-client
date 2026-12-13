import { adminErrorMessage, useLibraryAdmin } from '@mediamanager/app-state/admin';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import { i18n } from '@mediamanager/i18n';
import { resolveSchemaText, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { BackHandler, ScrollView, Text, TVFocusGuideView, useColorScheme, View } from 'react-native';
import { ScopedTheme } from 'uniwind';
import { PluginFields } from './PluginFields';
import { Action } from './Action';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;

export function LibraryAdmin({ hub, slot, close, insets }: {
  hub: Hub; slot: ConnectionSlot; close(): void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const systemTheme = useColorScheme();
  const t = useMessages();
  const appearance = usePreference(hub, 'admin_theme', systemTheme === 'light' ? 'light' : 'dark');
  const light = appearance.value === 'light';
  const admin = useLibraryAdmin(hub, slot.slotId, 'form');
  const [selectedSection, selectSection] = useState<string>();
  const locale = i18n.resolvedLanguage ?? 'en-US';
  const schema = admin.view?.schema;
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const label = (field: UiSchemaField) => resolveSchemaText(schema, field.labelKey, field.label, locale);
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!admin.busy && !admin.dirty) {
        if (admin.trail.length) { selectSection(undefined); admin.parentPage(); } else close();
      }
      return true;
    });
    return () => listener.remove();
  }, [admin.busy, admin.dirty, admin.trail, admin.parentPage, close]);
  return <ScopedTheme theme={light ? 'light' : 'dark'}><View className="flex-1 gap-4 bg-admin-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
      <Text accessibilityRole="header" className="flex-1 text-admin-ink text-4xl font-semibold" numberOfLines={1}>
        {admin.trail.at(-1)?.label ?? 'Server administration'}</Text>
      <Action light={light} label="Light appearance" checked={light} toggle press={() => appearance.update(light ? 'dark' : 'light')} />
      <Action light={light} label="Back to library" disabled={admin.busy || admin.dirty} press={close} />
    </TVFocusGuideView>
    <Text className="text-admin-secondary text-xl">{slot.serverName}</Text>
    {appearance.failed && <Text accessibilityRole="alert" className="text-admin-ink">{t('common:preferenceError')}</Text>}
    {(admin.error || admin.result || admin.busy) && <Text accessibilityLiveRegion="polite" className="text-admin-ink text-lg">
      {admin.error ? adminErrorMessage(admin.error) : admin.result?.message ?? 'Waiting for the server…'}
    </Text>}
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, padding: 3 }}>
      {admin.trail.length > 0 && <Action light={light} label={'Back to ' + (admin.trail.at(-2)?.label ?? 'server administration')}
        disabled={admin.busy || admin.dirty} press={() => { selectSection(undefined); admin.parentPage(); }} />}
      <View className="flex-row flex-wrap gap-2">{admin.pages?.map(page => <Action light={light} key={page.value} disabled={admin.busy || admin.dirty}
        label={resolveSchemaText(schema, page.labelKey, page.label, locale)} press={() => {
          selectSection(undefined); admin.openPage(page);
        }} />)}</View>
      {section && <>
      <View className="flex-row flex-wrap gap-2">{schema && schema.sections.length > 1 && schema.sections.map(group => <Action light={light} key={group.id}
        label={resolveSchemaText(schema, group.titleKey, group.title, locale)} checked={group.id === section.id}
        disabled={admin.busy} press={() => selectSection(group.id)} />)}</View>
      {schema && <PluginFields key={admin.view!.revision + ':' + section.id} schema={schema} sectionId={section.id}
        scope={JSON.stringify([slot.slotId, admin.trail.at(-1)?.value, section.id])} locale={locale} light={light}
        values={admin.draft} change={admin.setValue} busy={admin.busy} {...admin.fieldActions(section)} />}
      </>}
    </ScrollView>
      {section && changed.length > 0 && <View className="items-start gap-2 rounded-lg bg-admin-card p-3">
        <Text className="text-admin-ink text-xl">Review changes</Text>
        {section.fields.filter(field => changed.includes(field.id)).map(field => <Text key={field.id} className="text-admin-ink text-lg">{label(field)}</Text>)}
        <Action light={light} primary disabled={admin.busy} label="Apply changes" press={() => { if (!admin.busy) void admin.save(section); }} />
        <Action light={light} disabled={admin.busy} label="Discard all changes" press={admin.discard} />
      </View>}
  </View></ScopedTheme>;
}
