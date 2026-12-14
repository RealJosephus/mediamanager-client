import { pluginLabel } from '@mediamanager/i18n';
import { playbackSlotLabels, type PlaybackPluginInfo } from '@mediamanager/app-state/playback-plugins';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import type { openLibrarySource, RegisteredSourcePluginInfo } from './library-source';
import { playbackPluginsChanged, usePlaybackPluginRevision } from './playback-plugin-events';
import { SettingSwitch } from './selection-controls';
import { useShellActions } from './shell-bar';

export function InstalledPlugins({ source, plugins, busy, toggle }: {
  source: ReturnType<typeof openLibrarySource>; plugins: readonly RegisteredSourcePluginInfo[]; busy: boolean;
  toggle(id: string, enabled: boolean): void;
}) {
  const t = useMessages(), shell = useShellActions();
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
  function change(plugin: PlaybackPluginInfo, enabled: boolean) {
    void save(async () => {
      setEffects(await source.call('setPlaybackPlugin', plugin.id, enabled));
      playbackPluginsChanged(plugin.slot);
    });
  }
  const disabled = pending || busy;
  return <>
    {error && <p role="alert">{t('common:preferenceError')}</p>}
    <div className="sources-list">
      {plugins.map(plugin => <SettingSwitch key={plugin.id}
        label={plugin.playable ? plugin.name : `${plugin.name} · ${t('library:metadataOnlyBadge')}`}
        checked={plugin.enabled} disabled={disabled} onChange={next => toggle(plugin.id, next)} />)}
      {shell.onToggleWorkspacePlugin && shell.workspaces?.map(plugin => <SettingSwitch key={plugin.id}
        label={plugin.name} checked={plugin.enabled} disabled={disabled}
        onChange={next => void save(() => shell.onToggleWorkspacePlugin!(plugin.id, next))} />)}
    </div>
    {!!effects.length && <>
      <h4>{t('library:playbackPlugins')}</h4>
      <p>{t('library:playbackPluginHint')}</p>
      <div className="sources-list">
        {effects.map(plugin => <div key={plugin.id} className="plugin-preference">
          <SettingSwitch label={pluginLabel(plugin)} checked={plugin.enabled} disabled={disabled}
            description={[t(playbackSlotLabels[plugin.slot]), plugin.version, plugin.onDemand && t('library:firstUsePlugin')].filter(Boolean).join(' · ')}
            onChange={next => change(plugin, next)} />
          {plugin.onDemand && <button className="secondary" type="button" disabled={disabled}
            aria-label={t('library:blockPlugin') + ' ' + pluginLabel(plugin)} onClick={() => change(plugin, false)}>{t('library:blockPlugin')}</button>}
        </div>)}
      </div>
    </>}
  </>;
}
