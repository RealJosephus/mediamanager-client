import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { masks } from '@mediamanager/tv-library-bundle';
import { maskPlan, type MaskPlan } from '@mediamanager/host-core/video-mask';
import { checkHostCapabilities, defaultValuesForSchema, pluginInputValues, schemaInputError, validatePluginManifest,
  type SourcePluginFieldValues, type VideoMaskDescriptor } from '@mediamanager/plugin-sdk';
import { i18n } from '@mediamanager/i18n';
import { useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, View, type PressableInstance } from 'react-native';
import { Modal } from './LocalizedModal';
import { Action, PanelHeading } from './Action';
import { PluginFields } from './PluginFields';
import { openComments } from './danmaku-runtime';
import type { CommentDisplay } from './DanmakuOverlay';

const providers = masks.flatMap(entry => {
  const checked = validatePluginManifest(entry.manifest);
  return checked.valid && checked.manifest.slot === 'video-mask'
    && checkHostCapabilities(checked.manifest, new Set(['tfliteGpu'])).eligible
    ? [{ manifest: checked.manifest, bytecode: entry.bytecode }] : [];
});

export function ForegroundMask({ comments, available, selected, preparing, change, scope, interact, onOpen, failed }: {
  comments: CommentDisplay;
  available: readonly string[]; selected?: MaskPlan; preparing: boolean; change(plan?: MaskPlan): void; scope: string;
  interact(): void; onOpen(open: boolean): void; failed: boolean;
}) {
  const t = useMessages();
  const eligible = providers.filter(p => available.includes(p.manifest.id));
  const [id, setId] = useState(selected?.pluginId ?? eligible[0]?.manifest.id);
  const provider = eligible.find(p => p.manifest.id === id);
  const schema = provider?.manifest.uiSchema;
  const [values, setValues] = useState<SourcePluginFieldValues>(() => defaultValuesForSchema(schema));
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const request = useRef(0), menuOpen = useRef(false);
  const trigger = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const locale = i18n.resolvedLanguage ?? 'en-US';
  useEffect(() => () => { request.current++; if (menuOpen.current) onOpen(false); }, [onOpen]);
  function close() {
    request.current++; menuOpen.current = false; setBusy(false); setOpen(false); onOpen(false); interact();
    requestAnimationFrame(() => trigger.current?.requestTVFocus?.());
  }
  async function apply() {
    if (!provider) return;
    const generation = ++request.current;
    setBusy(true); setError(false);
    try {
      const session = await openComments(provider, scope, locale);
      try {
        if (request.current !== generation) return;
        const descriptor = await session.call<VideoMaskDescriptor>('describe', pluginInputValues(schema, values));
        if (request.current === generation) { change(maskPlan(provider.manifest, descriptor)); close(); }
      } finally { session.close(); }
    } catch { if (request.current === generation) { setBusy(false); setError(true); } }
  }
  if (!eligible.length) return null;
  return <>
    <Action ref={trigger} overlay iconOnly icon="layers" primary={!!selected}
      label={preparing ? t('danmaku:pendingMask') : localText('library:maskPlugin') + ' · ' + (selected ? localText('common:on') : localText('common:off'))} onFocus={interact}
      press={() => { interact(); menuOpen.current = true; setOpen(true); onOpen(true); }} />
    {failed && <Text accessibilityRole="alert" className="text-osd">{t('danmaku:maskUnavailable')}</Text>}
    <Modal visible={open} transparent onRequestClose={close}>
      <View className="flex-1 justify-center items-center bg-black/70">
        <ScrollView className="bg-black p-6 w-2/3" contentContainerStyle={{ gap: 8 }}>
          <PanelHeading title={localText('library:maskPlugin')} preferred overlay close={close} />
          <Action label={localText('common:off')} overlay checked={!selected} press={() => { change(); close(); }} />
          {selected && (['unmaskControls', 'unmaskFixed'] as const).map(key =>
            <Action key={key} overlay toggle label={t(`danmaku:${key}`)} checked={comments.settings[key] !== false}
              disabled={busy} press={() => comments.toggleMask(key)} />)}
          {eligible.map(p => <Action key={p.manifest.id} label={pluginLabel(p.manifest)} overlay checked={p === provider} disabled={busy}
            press={() => { setId(p.manifest.id); setValues(defaultValuesForSchema(p.manifest.uiSchema)); setError(false); }} />)}
          {schema && <PluginFields ranges schema={schema} values={values} scope={id + '/' + scope} locale={locale}
            busy={busy} change={(key, value) => setValues(prev => ({ ...prev, [key]: value }))} />}
          <Action label={localText('player:applyMask')} primary disabled={busy || !provider || !!schemaInputError(schema, values)} press={() => void apply()} />
          {error && <Text accessibilityRole="alert" className="text-osd">{localText('player:maskUnavailable')}</Text>}
        </ScrollView>
      </View>
    </Modal>
  </>;
}
