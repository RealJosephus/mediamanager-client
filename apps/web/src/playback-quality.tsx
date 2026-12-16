import type { QualityOption } from '@mediamanager/plugin-sdk';
import { qualityMenu, type Renditions } from '@mediamanager/app-state/renditions';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icon';
import { ChoiceMenu } from './selection-controls';

export function qualityLabel(entry: QualityOption, t: ReturnType<typeof useMessages>) {
  return entry.original ? t('library:originalQuality')
    : entry.auto ? t(entry.deliveryKind === 'rendition' ? 'library:abrQuality' : 'common:automatic') : entry.label;
}

export function PlaybackQuality({ options, selected, renditions, audioOnly, disabled, select, selectLocal }: {
  options: readonly QualityOption[];
  selected: string;
  renditions?: Renditions;
  audioOnly?: boolean;
  disabled?: boolean;
  select?(entry: QualityOption): void;
  selectLocal?(id: string): void;
}) {
  const t = useMessages();
  const menu = qualityMenu(options, selected, renditions);
  const choices = menu.options.map(entry => ({ value: entry.id, label: qualityLabel(entry, t) }));
  if (!choices.length) return null;
  const label = t(audioOnly ? 'library:audioQuality' : 'library:quality');
  return <fieldset className="audio-options" disabled={disabled}>
    <legend>{label}</legend>
    {choices.length === 1 ? <span className="quality-static">{choices[0]!.label}<Icon name="check" size={16} /></span> :
      <ChoiceMenu<string> label={label} hideLabel value={menu.selected} disabled={disabled}
        choices={choices} onChange={id => {
          if (id === menu.selected) return;
          if (renditions && id.startsWith('local:')) {
            selectLocal?.(id.slice('local:'.length));
            return;
          }
          const chosen = options.find(entry => 'source:' + entry.id === id);
          if (chosen) select?.(chosen);
        }} />}
  </fieldset>;
}

export function DirectQuality({ renditions }: { renditions: Renditions }) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef<Renditions | undefined>(renditions);
  useEffect(() => {
    active.current = renditions;
    setBusy(false); setError(false);
    return () => { active.current = undefined; };
  }, [renditions]);
  async function select(id: string) {
    if (busy) return;
    setBusy(true); setError(false);
    try { await renditions.select(id); }
    catch { if (active.current === renditions) setError(true); }
    finally { if (active.current === renditions) setBusy(false); }
  }
  return <>
    <PlaybackQuality options={[]} selected="" renditions={renditions} selectLocal={select} disabled={busy} />
    {error && <p role="alert">{t('library:trackError')}</p>}
  </>;
}
