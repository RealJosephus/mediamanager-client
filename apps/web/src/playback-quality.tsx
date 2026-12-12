import type { QualityOption } from '@mediamanager/plugin-sdk';
import { qualityMenu, type Renditions } from '@mediamanager/app-state/renditions';
import { useMessages } from '@mediamanager/i18n/react';
import { ChoiceMenu } from './selection-controls';

export function qualityLabel(entry: QualityOption, t: ReturnType<typeof useMessages>) {
  return entry.original ? t('library:originalQuality')
    : entry.auto && entry.deliveryKind !== 'rendition' ? t('common:automatic') : entry.label;
}

export function PlaybackQuality({ options, selected, renditions, disabled, select, selectLocal }: {
  options: readonly QualityOption[];
  selected: string;
  renditions?: Renditions;
  disabled?: boolean;
  select(entry: QualityOption): void;
  selectLocal?(id: string): void;
}) {
  const t = useMessages();
  const menu = qualityMenu(options, selected, renditions);
  const choices = menu.options.map(entry => ({ value: entry.id, label: qualityLabel(entry, t) }));
  if (!choices.length) return null;
  return <fieldset className="audio-options" disabled={disabled}>
    <legend>{t('library:quality')}</legend>
    {choices.length === 1 ? <span>{choices[0]!.label}</span> :
      <ChoiceMenu<string> label={t('library:quality')} hideLabel value={menu.selected} disabled={disabled}
        choices={choices} onChange={id => {
          if (id === menu.selected) return;
          if (renditions && id.startsWith('local:')) {
            selectLocal?.(id.slice('local:'.length));
            return;
          }
          const chosen = options.find(entry => 'source:' + entry.id === id);
          if (chosen) select(chosen);
        }} />}
  </fieldset>;
}
