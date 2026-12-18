import { pluginLabel, type MessageKey } from '@mediamanager/i18n';
import { playbackSlotLabels, type PlaybackPluginInfo, type PlaybackPluginPreference } from '@mediamanager/app-state/playback-plugins';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { openLibrarySource, RegisteredSourcePluginInfo } from './library-source';
import { playbackPluginsChanged, usePlaybackPluginRevision } from './playback-plugin-events';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { useShellActions } from './shell-bar';
import { Icon } from './icon';
import { DiscardChanges, Modal } from './modal';
import { PluginFields, useConnectionFeedback, type PluginFieldValues } from './plugin-fields';
import { schemaFieldError, schemaText } from '@mediamanager/app-state/schema-fields';
import { pluginInputValues, restoreSchemaValues, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';

type Plugin = RegisteredSourcePluginInfo;

function catalogTitle(plugin: Plugin, locale: string) {
  const section = plugin.uiSchema?.sections[0];
  return schemaText(plugin.uiSchema, section?.titleKey, section?.title || plugin.name, locale);
}

export function CatalogSettings({ plugin, slotId, locale, busy, error, clearError, close, save }: {
  plugin: Plugin; slotId?: string; locale: string; busy: boolean; error?: MessageKey; clearError(): void; close(): void;
  save(values: SourcePluginFieldValues, reset: boolean): void;
}) {
  const t = useMessages(), schema = plugin.uiSchema;
  const [initial] = useState(() => restoreSchemaValues(schema, slotId && plugin.discoverySettings?.[slotId]));
  const [values, change] = useState<PluginFieldValues>(initial);
  const [reset, setReset] = useState(false), [discard, ask] = useState(false);
  const defaults = restoreSchemaValues(schema, undefined);
  const hasKey = slotId && plugin.discoverySlotsWithKey?.includes(slotId);
  const savedKey = !reset && hasKey;
  const draft = JSON.stringify(values);
  const canReset = savedKey || draft !== JSON.stringify(defaults);
  const dirty = reset && hasKey || draft !== JSON.stringify(initial);
  const form = useRef<HTMLFormElement>(null);
  const [invalid, report] = useState<{ id: string; message: string }>();
  const issue = useMemo(() => {
    if (!error) return invalid;
    const field = schema?.sections.flatMap(section => section.fields).find(field =>
      error === 'library:discoveryKeyInvalid' ? field.kind === 'secret' :
      error === 'library:addressError' ? field.format === 'url' :
      error === 'library:discoveryLanguageInvalid' && field.id === 'locale');
    return field && { id: field.id, message: t(error) };
  }, [schema, error, invalid, t]);
  const failure = error && !issue ? t(error) : undefined;
  useConnectionFeedback(form, busy, issue, failure);
  function dismiss() {
    if (busy) return;
    if (dirty) ask(true);
    else close();
  }
  function clear() { report(undefined); clearError(); }
  return <Modal title={catalogTitle(plugin, locale)} className="mm-connect-wizard" dismissOnBackdrop onCancel={dismiss}
    navigation={{ icon: 'back', disabled: busy }}>
    <div className="connection-body">
      <form ref={form} className="server-login connection-form" noValidate onSubmit={event => {
        event.preventDefault();
        if (busy || slotId && !dirty) return;
        const problem = schemaFieldError(schema, values);
        if (problem) { report({ id: problem.field.id, message: problem.message }); return; }
        save(pluginInputValues(schema, values), reset);
      }}>
        {savedKey && <p className="mm-settings-note">{t('library:discoveryKeySaved')}</p>}
        {schema && <PluginFields schema={schema} scope={plugin.id} locale={locale} busy={busy} values={values} validation={{ issue }}
          change={(id, value) => { clear(); change(prev => ({ ...prev, [id]: value })); }} />}
        {failure && <p role="alert" className="login-error"><Icon name="warning" size={17} />{failure}</p>}
        <div className="login-actions">
          <button type="button" className="secondary" disabled={busy || !canReset} onClick={() => {
            setReset(true); change(defaults); clear();
          }}>{t('library:restoreDefaults')}</button>
          <button type="submit" className="primary" disabled={busy || !!slotId && !dirty}>
            {busy ? <span role="status">{t('library:connecting')}</span> : t('common:apply')}
          </button>
        </div>
      </form>
    </div>
    {discard && <DiscardChanges onCancel={() => ask(false)} discard={close} />}
  </Modal>;
}

export function InstalledPlugins({ source, plugins, busy, toggle, configure }: {
  source: ReturnType<typeof openLibrarySource>; plugins: readonly RegisteredSourcePluginInfo[]; busy: boolean;
  toggle(id: string, enabled: boolean): void;
  configure(plugin: Plugin): void;
}) {
  const t = useMessages(), shell = useShellActions();
  const catalogs = plugins.filter(plugin => plugin.directDiscovery);
  const [effects, setEffects] = useState<PlaybackPluginInfo[]>([]);
  const [pending, setPending] = useState(false), [error, setError] = useState(false);
  const revision = usePlaybackPluginRevision(), writing = useRef(false);
  useEffect(() => {
    let current = true;
    void source.call('listPlaybackPlugins').then(next => { if (current) setEffects(next); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [revision, source]);
  async function save(change: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    setError(false); setPending(true);
    try { await change(); } catch { setError(true); }
    finally { writing.current = false; setPending(false); }
  }
  function change(plugin: PlaybackPluginInfo, preference: PlaybackPluginPreference) {
    void save(async () => {
      setEffects(await source.call('setPlaybackPlugin', plugin.id, preference));
      playbackPluginsChanged(plugin.slot);
    });
  }
  const disabled = pending || busy;
  return <>
    {error && <p role="alert">{t('common:preferenceError')}</p>}
    <div className="plugin-list">
      {plugins.filter(plugin => !plugin.directDiscovery).map(plugin => <SettingSwitch key={plugin.id}
        label={plugin.name}
        checked={plugin.enabled} disabled={disabled} onChange={next => toggle(plugin.id, next)} />)}
      {shell.onToggleWorkspacePlugin && shell.workspaces?.map(plugin => <SettingSwitch key={plugin.id}
        label={plugin.name} checked={plugin.enabled} disabled={disabled}
        onChange={next => void save(() => shell.onToggleWorkspacePlugin!(plugin.id, next))} />)}
    </div>
    {!!catalogs.length && <>
      <h4>{t('library:discover')}</h4>
      {catalogs.map(plugin => {
        const enabled = plugin.enabled || !!plugin.onDemand;
        const configurable = enabled && !!plugin.uiSchema;
        return <div key={plugin.id} className="catalog-plugin">
          {configurable && <button type="button" className="catalog-settings" disabled={disabled} aria-haspopup="dialog"
            aria-label={plugin.name + ' · ' + t('home:settings')} title={t('home:settings')}
            onClick={() => configure(plugin)}><bdi>{plugin.name}</bdi><Icon name="settings" size={18} /></button>}
          <SettingSwitch label={plugin.name} hideLabel={configurable} checked={enabled} disabled={disabled}
            onChange={next => toggle(plugin.id, next)} />
        </div>;
      })}
    </>}
    {!!effects.length && <>
      <h4>{t('library:playbackPlugins')}</h4>
      <div className="plugin-list">
        {effects.map(plugin => <ChoiceMenu<'on-demand' | 'on' | 'off'> key={plugin.id}
          label={pluginLabel(plugin)} disabled={disabled}
          value={plugin.onDemand ? 'on-demand' : plugin.enabled ? 'on' : 'off'}
          choices={[
            { value: 'on-demand', label: t('library:pluginOnDemand'), subtitle: t('library:firstUsePlugin'),
              group: t(playbackSlotLabels[plugin.slot]) + ' · ' + plugin.version },
            { value: 'on', label: t('common:on'), subtitle: t('library:playbackPluginHint') },
            { value: 'off', label: t('common:off') },
          ]}
          onChange={next => change(plugin, next === 'on-demand' ? next : next === 'on')} />)}
      </div>
    </>}
  </>;
}
