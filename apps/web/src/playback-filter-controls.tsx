import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import { useCallback, useEffect, useState } from 'react';
import type { LibraryHost } from './library-host-port';
import type { FilterTarget } from '@mediamanager/host-core/playback-filters';
import { usePlaybackFilters, type FilterCatalogPort } from '@mediamanager/app-state/playback-filters';
import { openPluginWorker } from './library-source';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import { ChoiceMenu } from './selection-controls';

function openCatalog(host?: LibraryHost): FilterCatalogPort {
  const worker = openPluginWorker(host);
  return { providers: () => worker.call('playbackFilterProviders'),
    plans: (id, kinds) => worker.call('playbackFilterPlans', id, kinds),
    detect: (id, preset, frame) => worker.call('detectPlaybackCrop', id, preset, frame),
    close: worker.close };
}

export function PlaybackFilterControls({ target, host }: { target?: FilterTarget; host?: LibraryHost }) {
  const [opened, setOpened] = useState(false), [blocked, setBlocked] = useState<FilterTarget>();
  const [generation, refresh] = useState(0);
  const plugins = usePlaybackPluginRevision('playback-filter');
  useEffect(() => target?.subscribe?.(() => refresh(value => value + 1)), [target]);
  useEffect(() => {
    const stop = () => setBlocked(target);
    target?.lifetime?.addEventListener('abort', stop);
    return () => target?.lifetime?.removeEventListener('abort', stop);
  }, [target]);
  if (!target?.kinds.length || target === blocked || target.lifetime?.aborted) return null;
  return <details className="audio-options" onToggle={e => { if (e.currentTarget.open) setOpened(true); }}>
    <summary>{localText('library:filterPlugin')}</summary>
    {opened && <FilterSettings key={generation + ':' + plugins} target={target} host={host} />}
  </details>;
}

function FilterSettings({ target, host }: { target: FilterTarget; host?: LibraryHost }) {
  const settings = usePlaybackFilters(target, useCallback(() => openCatalog(host), [host]));
  const off = { value: '', label: localText('common:off') };
  return <>
    <ChoiceMenu label={localText('player:filterProvider')} value={settings.provider} disabled={settings.busy}
      choices={[off, ...settings.providers.map(p => ({ value: p.id, label: pluginLabel(p) }))]} onChange={settings.changeProvider} />
    {target.kinds.map(kind => {
      const plans = settings.plans.filter(p => p.operation.kind === kind);
      if (!plans[0]) return null;
      const choices = plans.map(p => ({ value: p.id, label: pluginLabel(p) }));
      return <ChoiceMenu key={kind} label={pluginLabel({ name: plans[0].group, localizedNames: plans[0].localizedGroups })} value={settings.selected[kind]?.id ?? ''}
        choices={[off, ...choices]} disabled={settings.busy} onChange={id => settings.choose(kind, id)} />;
    })}
    {settings.selected.resample && <p role="status">{settings.mixing ? localText('player:mixing') : localText('player:waitingMix')}</p>}
    {settings.error && <p role="status">{settings.error}</p>}
  </>;
}
