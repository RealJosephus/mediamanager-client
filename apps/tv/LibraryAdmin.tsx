import { adminErrorMessage, pathRules, useLibraryAdmin } from '@mediamanager/app-state/admin';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { i18n } from '@mediamanager/i18n';
import { resolveSchemaText, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { useState } from 'react';
import { ScrollView, Text, TextInput, TVFocusGuideView, useColorScheme, View } from 'react-native';
import { ScopedTheme } from 'uniwind';
import { Action } from './Action';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;

export function LibraryAdmin({ hub, slot, close, insets }: {
  hub: Hub; slot: ConnectionSlot; close(): void; insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const systemTheme = useColorScheme();
  const [appearance, setAppearance] = useState<'light' | 'dark'>();
  const light = (appearance ?? systemTheme) === 'light';
  const admin = useLibraryAdmin(hub, slot.slotId);
  const [selectedSection, selectSection] = useState<string>();
  const [confirmation, confirm] = useState<UiSchemaField>();
  const locale = i18n.resolvedLanguage ?? 'en-US';
  const schema = admin.view?.schema;
  const section = schema?.sections.find(group => group.id === selectedSection) ?? schema?.sections[0];
  const changed = section ? Object.keys(admin.changes(section)) : [];
  const label = (field: UiSchemaField) => resolveSchemaText(schema, field.labelKey, field.label, locale);
  const inputStyle = 'bg-admin-card text-admin-ink border border-secondary focus:border-admin-ink rounded-lg px-4 py-2 text-xl';

  function render(field: UiSchemaField) {
    const value = admin.draft[field.id];
    const set = (next: unknown) => { if (!admin.busy) admin.setValue(field.id, next); };
    const options = field.options ?? [];
    switch (field.kind) {
      case 'status-card':
        return <View key={field.id} className="bg-admin-card rounded-lg p-3 gap-1">
          <Text className="text-admin-ink text-xl">{label(field)}</Text>
          <Text className="text-admin-secondary text-lg">{String(value ?? '')}</Text>
        </View>;
      case 'danger-action':
        return <Action light={light} key={field.id} label={label(field)} press={() => { if (!admin.busy) confirm(field); }} />;
      case 'switch':
        return <Action light={light} toggle key={field.id} label={label(field)} checked={value === true} press={() => set(value !== true)} />;
      case 'rule-io':
        return <View key={field.id} className="gap-2">
          <Text className="text-admin-ink text-xl">{label(field)}</Text>
          <TextInput className={inputStyle} accessibilityLabel={label(field)} editable={!admin.busy} multiline
            autoCorrect={false} autoCapitalize="none" value={String(value ?? '')} onChangeText={set} />
        </View>;
      case 'select':
        return <View key={field.id} className="gap-2">
          <Text className="text-admin-ink text-xl">{label(field)}</Text>
          <View className="flex-row flex-wrap gap-2">{options.map(option => <Action light={light} key={option.value}
            label={resolveSchemaText(schema, option.labelKey, option.label, locale)}
            checked={value === option.value} press={() => set(option.value)} />)}</View>
        </View>;
      case 'path-rules': {
        const rules = pathRules(value);
        const defaultValue = options[0]?.value;
        return <View key={field.id} className="gap-2">
          <Text className="text-admin-ink text-xl">{label(field)}</Text>
          {rules.map((rule, index) => <View key={index} className="items-start gap-2 rounded-lg bg-admin-card p-3">
            <TextInput className={inputStyle} accessibilityLabel="Path prefix" value={rule.path} editable={!admin.busy}
              onChangeText={path => set(rules.map((row, i) => i === index ? { ...row, path } : row))} />
            <View className="flex-row flex-wrap gap-2">{options.map(option => <Action light={light} key={option.value}
              label={resolveSchemaText(schema, option.labelKey, option.label, locale)} checked={rule.value === option.value}
              press={() => set(rules.map((row, i) => i === index ? { ...row, value: option.value } : row))} />)}</View>
            <Action light={light} label="Remove rule" press={() => set(rules.filter((_, i) => i !== index))} />
          </View>)}
          {defaultValue && <Action light={light} label="Add rule" press={() => set([...rules, { path: '', value: defaultValue }])} />}
        </View>;
      }
      default:
        return <View key={field.id} className="gap-2">
          <Text className="text-admin-ink text-xl">{label(field)}</Text>
          <TextInput className={inputStyle} accessibilityLabel={label(field)} editable={!admin.busy}
            value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
            secureTextEntry={field.kind === 'secret'} keyboardType={field.kind === 'number' ? 'numeric' : 'default'}
            onChangeText={text => set(field.kind === 'number' && text.trim() ? Number(text) : text)} />
        </View>;
    }
  }

  return <ScopedTheme theme={light ? 'light' : 'dark'}><View className="flex-1 gap-4 bg-admin-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
      <Text accessibilityRole="header" className="flex-1 text-admin-ink text-4xl font-semibold" numberOfLines={1}>
        {admin.trail.at(-1)?.label ?? 'Server administration'}</Text>
      <Action light={light} label="Light appearance" checked={light} toggle press={() => setAppearance(light ? 'dark' : 'light')} />
      <Action light={light} label="Back to library" disabled={admin.busy || admin.dirty} press={close} />
    </TVFocusGuideView>
    <Text className="text-admin-secondary text-xl">{slot.serverName}</Text>
    {(admin.error || admin.result || admin.busy) && <Text accessibilityLiveRegion="polite" className="text-admin-ink text-lg">
      {admin.error ? adminErrorMessage(admin.error) : admin.result?.message ?? 'Waiting for the server…'}
    </Text>}
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, padding: 3 }}>
      {admin.trail.length > 0 && <Action light={light} label={'Back to ' + (admin.trail.at(-2)?.label ?? 'server administration')}
        press={() => { if (!admin.busy && !admin.dirty) { selectSection(undefined); confirm(undefined); admin.parentPage(); } }} />}
      <View className="flex-row flex-wrap gap-2">{admin.view?.pages?.filter(page => !page.requiresHtml).map(page => <Action light={light} key={page.value}
        label={resolveSchemaText(schema, page.labelKey, page.label, locale)} press={() => {
          if (!admin.busy && !admin.dirty) { selectSection(undefined); confirm(undefined); admin.openPage(page); }
        }} />)}</View>
      {section && <>
      <View className="flex-row flex-wrap gap-2">{schema && schema.sections.length > 1 && schema.sections.map(group => <Action light={light} key={group.id}
        label={resolveSchemaText(schema, group.titleKey, group.title, locale)} checked={group.id === section.id}
        press={() => { if (!admin.busy) { selectSection(group.id); confirm(undefined); } }} />)}</View>
      {section.fields.map(render)}
      {confirmation && <View className="items-start gap-2 rounded-lg bg-admin-card p-3">
        <Text className="text-admin-ink text-xl">{resolveSchemaText(schema, confirmation.confirmMessageKey, confirmation.confirmMessage ?? '', locale)}</Text>
        <View className="flex-row gap-2">
          <Action light={light} label="Cancel" preferred press={() => confirm(undefined)} />
          <Action light={light} label={label(confirmation)} press={() => {
            confirm(undefined);
            void admin.act(section, confirmation.id);
          }} />
        </View>
      </View>}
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
