import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import type { ShaderPlan, ShaderTier } from '@mediamanager/host-core/video-shaders';
import { tvShaderCatalog } from './shader-runtime';
import { tvPluginHost } from './plugin-native';
import { effectStorage } from './library';
import { playbackPlugins, playbackPrograms } from './playback-plugins';
import { version } from './package.json';
import { i18n } from '@mediamanager/i18n';
import { defaultValuesForSchema, schemaInputError, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, View } from 'react-native';
import { Modal, type FocusButton } from './LocalizedModal';
import { Action, PanelHeading } from './Action';
import { playerPanels } from '@mediamanager/app-state/player-controls';
import { PluginFields } from './PluginFields';

export function VideoShaders({ revision, tier, apply, interact, onOpen, scope = 'local', allowed }: {
  allowed: ReadonlySet<string>;
  revision: number; tier: ShaderTier; scope?: string; apply(revision: number, selection: string): Promise<void>;
  interact(): void; onOpen(value: boolean): void;
}) {
  const [catalog, setCatalog] = useState<ReturnType<typeof tvShaderCatalog>>();
  const locale = i18n.resolvedLanguage ?? 'en-US';
  useEffect(() => {
    const owner = tvShaderCatalog(playbackPrograms['video-shader'], scope, tvPluginHost, effectStorage, version, locale, playbackPlugins.grant);
    setCatalog({ ...owner, providers: owner.providers.filter(item => allowed.has(item.id)) });
    return () => { void owner.close(); };
  }, [scope, locale]);
  const [open, setOpen] = useState(false), [provider, setProvider] = useState('');
  const [plans, setPlans] = useState<ShaderPlan[]>([]), [selected, setSelected] = useState<ShaderPlan>();
  const [values, setValues] = useState<SourcePluginFieldValues>({}), [applied, saveValues] = useState<SourcePluginFieldValues>({});
  const schema = catalog?.providers.find(item => item.id === provider)?.uiSchema;
  const [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const current = useRef(true), sequence = useRef<Promise<void> | undefined>(undefined), menuOpen = useRef(false);
  const trigger = useRef<FocusButton>(null);
  const empty = JSON.stringify({ pluginId: '', assets: [] });
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
      if (menuOpen.current) onOpen(false);
      if (sequence.current) void sequence.current.then(() => apply(revision, empty)).catch(() => {});
    };
  }, [revision, apply, onOpen, empty]);
  useEffect(() => {
    let active = true;
    if (catalog && provider && !schemaInputError(schema, applied)) void playbackPlugins.resume('video-shader', provider)
      .then(() => active ? catalog.passes(provider, tier, applied, scope) : []).then(items => {
      if (active) { setPlans(items); setError(!items.length); }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [provider, catalog, tier, applied, scope, schema]);
  function close() {
    menuOpen.current = false;
    setOpen(false); onOpen(false); interact();
  }
  function choose(plan?: ShaderPlan) {
    interact(); setBusy(true); setError(false);
    const selection = plan ? JSON.stringify({ pluginId: plan.pluginId, assets: plan.glsl }) : empty;
    sequence.current = (sequence.current ?? Promise.resolve()).then(async () => {
      if (plan) await playbackPlugins.resume('video-shader', plan.pluginId);
      if (current.current) await apply(revision, selection);
    }).then(() => {
      if (current.current) {
        if (!plan) { catalog?.release(); setProvider(''); setPlans([]); }
        setSelected(plan); setBusy(false); close();
      }
    }, () => { if (current.current) { setBusy(false); setError(true); } });
  }
  if (!catalog?.providers.length) return null;
  return <>
    <Action ref={trigger} overlay iconOnly icon={playerPanels.effects.icon} primary={!!selected}
      label={localText('library:shaderPlugin') + ' · ' + (selected ? pluginLabel(selected) : localText('common:off'))} onFocus={interact} press={() => {
      interact(); menuOpen.current = true; setOpen(true); onOpen(true);
    }} />
    <Modal visible={open} transparent onRequestClose={close} returnFocus={trigger}>
      <View className="flex-1 justify-center items-center bg-black/70">
        <ScrollView className="bg-black p-6" contentContainerStyle={{ gap: 8 }}>
          <PanelHeading title={localText('library:shaderPlugin')} preferred overlay close={close} />
          <Action label={localText('common:off')} overlay checked={!selected} disabled={busy} press={() => choose()} />
          {catalog.providers.map(p => <Action key={p.id} label={pluginLabel(p)} overlay checked={provider === p.id} disabled={busy} press={() => {
            interact();
            if (provider === p.id) return;
            setBusy(true); setError(false);
            void playbackPlugins.activate('video-shader', p.id).then(() => {
              if (!current.current) return;
              const defaults = defaultValuesForSchema(p.uiSchema);
              setBusy(false); setPlans([]); setProvider(p.id); setValues(defaults); saveValues(defaults);
            }, () => { if (current.current) { setBusy(false); setError(true); } });
          }} />)}
          {schema && <PluginFields key={provider} schema={schema} scope={JSON.stringify([provider, scope])} locale={i18n.resolvedLanguage ?? 'en-US'}
            values={values} busy={busy} change={(id, value) => setValues(prev => ({ ...prev, [id]: value }))} />}
          {schema && values !== applied && <Action label={localText('player:applyShader')} disabled={busy || !!schemaInputError(schema, values)}
            press={() => { interact(); setPlans([]); saveValues(values); }} />}
          {plans.map(p => <Action key={p.id} label={pluginLabel(p)} overlay disabled={busy}
            checked={p.id === selected?.id && p.pluginId === selected.pluginId} press={() => choose(p)} />)}
          {error && <Text accessibilityRole="alert" className="text-osd">{localText('player:shaderFailure')}</Text>}
        </ScrollView>
      </View>
    </Modal>
  </>;
}
