import { useEffect, useState } from 'react';
import type { FilterTarget } from '@mediamanager/host-core/playback-filters';
import { usePlaybackFilters, type FilterCatalogPort } from '@mediamanager/app-state/playback-filters';
import { openPluginWorker } from './library-source';
import { ChoiceMenu } from './selection-controls';

function openCatalog(): FilterCatalogPort {
  const worker = openPluginWorker();
  return { providers: () => worker.call('playbackFilterProviders'),
    plans: (id, kinds) => worker.call('playbackFilterPlans', id, kinds),
    detect: (id, preset, frame) => worker.call('detectPlaybackCrop', id, preset, frame),
    close: worker.close };
}

export function PlaybackFilterControls({ target }: { target?: FilterTarget }) {
  const [opened, setOpened] = useState(false), [blocked, setBlocked] = useState<FilterTarget>();
  const [generation, refresh] = useState(0);
  useEffect(() => target?.subscribe?.(() => refresh(value => value + 1)), [target]);
  useEffect(() => {
    const stop = () => setBlocked(target);
    target?.lifetime?.addEventListener('abort', stop);
    return () => target?.lifetime?.removeEventListener('abort', stop);
  }, [target]);
  if (!target?.kinds.length || target === blocked || target.lifetime?.aborted) return null;
  return <details className="audio-options" onToggle={e => { if (e.currentTarget.open) setOpened(true); }}>
    <summary>Playback filters</summary>
    {opened && <FilterSettings key={generation} target={target} />}
  </details>;
}

function FilterSettings({ target }: { target: FilterTarget }) {
  const settings = usePlaybackFilters(target, openCatalog);
  const off = { value: '', label: 'Off' };
  return <>
    <ChoiceMenu label="Filter provider" value={settings.provider} disabled={settings.busy}
      choices={[off, ...settings.providers.map(p => ({ value: p.id, label: p.name }))]} onChange={settings.changeProvider} />
    {target.kinds.map(kind => {
      const plans = settings.plans.filter(p => p.operation.kind === kind);
      if (!plans[0]) return null;
      const choices = plans.map(p => ({ value: p.id, label: p.name }));
      return <ChoiceMenu key={kind} label={plans[0].group} value={settings.selected[kind]?.id ?? ''}
        choices={[off, ...choices]} disabled={settings.busy} onChange={id => settings.choose(kind, id)} />;
    })}
    {settings.selected.resample && <p role="status">{settings.mixing ? 'Mixing display frames' : 'Waiting for display-synced frame mixing'}</p>}
    {settings.error && <p role="status">{settings.error}</p>}
  </>;
}
