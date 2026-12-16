import { pluginLabel } from '@mediamanager/i18n';
import { playbackSlotLabels, type PlaybackPluginInfo, type PlaybackPluginPreference } from '@mediamanager/app-state/playback-plugins';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import type { openLibrarySource, RegisteredSourcePluginInfo } from './library-source';
import { playbackPluginsChanged, usePlaybackPluginRevision } from './playback-plugin-events';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { useShellActions } from './shell-bar';
import { Icon } from './icon';
import { Modal } from './modal';
import { PluginFields, type PluginFieldValues } from './plugin-fields';
import { schemaError, schemaText } from '@mediamanager/app-state/schema-fields';
import { pluginInputValues, restoreSchemaValues, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';

type Plugin = RegisteredSourcePluginInfo;

function catalogTitle(plugin: Plugin, locale: string) {
  const section = plugin.uiSchema?.sections[0];
  return schemaText(plugin.uiSchema, section?.titleKey, section?.title || plugin.name, locale);
}

export function CatalogSettings({ plugin, slotId, locale, busy, error, clearError, close, save }: {
  plugin: Plugin; slotId?: string; locale: string; busy: boolean; error?: string; clearError(): void; close(): void;
  save(values: SourcePluginFieldValues, reset: boolean): void;
}) {
  const t = useMessages(), schema = plugin.uiSchema;
  const [values, change] = useState<PluginFieldValues>(() => restoreSchemaValues(schema, slotId && plugin.discoverySettings?.[slotId]));
  const [reset, setReset] = useState(false);
  const defaults = restoreSchemaValues(schema, undefined);
  const savedKey = !reset && slotId && plugin.discoverySlotsWithKey?.includes(slotId);
  const canReset = savedKey || Object.keys(defaults).some(id => values[id] !== defaults[id]);
  const [issue, report] = useState<string>();
  const title = catalogTitle(plugin, locale);
  return <Modal title={title} hideTitle className="mm-connect-wizard" dismissOnBackdrop onCancel={close}>
    <header className="library-heading">
      <button type="button" className="login-back" disabled={busy} onClick={close} aria-label={t('library:musicBack')}><Icon name="back" /></button>
      <h2>{title}</h2>
    </header>
    <div className="connection-body">
      <form className="server-login connection-form" noValidate onSubmit={event => {
        event.preventDefault();
        const message = schemaError(schema, values);
        if (message) { report(message); return; }
        save(pluginInputValues(schema, values), reset);
      }}>
        {savedKey && <p className="mm-settings-note">{t('library:discoveryKeySaved')}</p>}
        {schema && <PluginFields schema={schema} scope={plugin.id} locale={locale} busy={busy} values={values}
          change={(id, value) => { report(undefined); clearError(); change(prev => ({ ...prev, [id]: value })); }} />}
        {(issue || error) && <p role="alert" className="login-error">{issue || error}</p>}
        <div className="login-actions">
          <button type="button" className="secondary" disabled={busy || !canReset} onClick={() => {
            setReset(true); change(defaults); report(undefined); clearError();
          }}>{t('library:restoreDefaults')}</button>
          <button type="submit" className="primary" disabled={busy}>{t('common:apply')}</button>
        </div>
      </form>
    </div>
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
      {catalogs.map(plugin => <div key={plugin.id} className="catalog-plugin">
        <SettingSwitch label={plugin.name} checked={plugin.enabled || !!plugin.onDemand} disabled={disabled}
          onChange={next => toggle(plugin.id, next)} />
        {(plugin.enabled || plugin.onDemand) && plugin.uiSchema && <button type="button" className="secondary"
          disabled={disabled} aria-haspopup="dialog" aria-label={plugin.name + ' · ' + t('home:settings')}
          onClick={() => configure(plugin)}><Icon name="settings" size={16} />{t('home:settings')}</button>}
      </div>)}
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
