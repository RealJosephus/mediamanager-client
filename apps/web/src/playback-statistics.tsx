import { diagnosticValue, formatMeasurement, message as localText } from '@mediamanager/i18n';
import { createPortal } from 'react-dom';
import { usePanelStage, usePlayerAction } from './player-panels';
import { SettingSwitch } from './selection-controls';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useState } from 'react';
import type { SourceStreamStripStats } from '@mediamanager/plugin-sdk';

export interface PlaybackStatistics {
  pipeline: string;
  fallback?: string;
  mediaType?: string;
  videoCodec?: string;
  context?: string;
  headsetCompute?: string;
  hardwareDecoder?: string;
  transfer?: string;
  colorMatrix?: string;
  colorLevels?: string;
  colorPrimaries?: string;
  width?: number;
  height?: number;
  frames?: number;
  dropped?: number;
  audioTrack?: string;
  audioOutput?: string;
  audioCodec?: string;
  audioFormat?: string;
  syncErrorMs?: number;
  streamStripStats?: SourceStreamStripStats;
}

interface StreamSummary {
  slotId?: string;
  mediaSourceId?: string;
  quality?: string;
  rendition?: string;
}

export function StatisticsPanel({ read, source, stream }: { read: () => PlaybackStatistics | Promise<PlaybackStatistics>; source?: string; stream?: StreamSummary }) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const metric = (value: number, precision?: number) => formatMeasurement(value, formatLocale, precision);
  const [open, setOpen] = useState(false);
  const stage = usePanelStage();
  usePlayerAction('i', () => setOpen(value => !value));
  const [stats, setStats] = useState<PlaybackStatistics>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: number;
    async function update() {
      try {
        const next = await read();
        if (active) { setStats(next); setError(''); }
      } catch (reason) { if (active) setError(String(reason)); }
      if (active) timer = window.setTimeout(update, 500);
    }
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [open, read]);
  const rows: [string, string | number | undefined][] = stats ? [
    [localText('player:slot'), stream?.slotId], [localText('player:mediaSource'), stream?.mediaSourceId],
    [t('library:quality'), stream?.quality], [localText('player:rendition'), stream?.rendition],
    [t('player:source'), source ?? t('player:localFile')], [t('player:pipeline'), stats.pipeline],
    [t('player:fallbackReason'), diagnosticValue('fallback', stats.fallback)], [t('player:mediaType'), stats.mediaType],
    [t('player:videoCodec'), stats.videoCodec], [t('player:gpuContext'), stats.context],
    [t('player:hardwareDecoder'), diagnosticValue('decoder', stats.hardwareDecoder)],
    [t('diagnostics:outputTransfer'), diagnosticValue('color', stats.transfer)],
    [t('diagnostics:space'), diagnosticValue('color', stats.colorMatrix)],
    [t('diagnostics:range'), diagnosticValue('color', stats.colorLevels)],
    [t('diagnostics:primaries'), diagnosticValue('color', stats.colorPrimaries)],
    [t('player:headsetCompute'), stats.headsetCompute],
    [localText('player:codec'), stats.audioCodec], [localText('player:audioOutput'), stats.audioOutput], [localText('player:audioFormat'), stats.audioFormat],
    [t('player:dimensions'), stats.width && stats.height ? `${metric(stats.width)} × ${metric(stats.height)}` : undefined],
    [t('player:renderedFrames'), stats.frames], [t('player:droppedFrames'), stats.dropped], [t('player:audioTrack'), stats.audioTrack],
    [t('player:syncError'), stats.syncErrorMs === undefined ? undefined : t('player:milliseconds', { value: (stats.syncErrorMs > 0 ? '+' : '') + metric(stats.syncErrorMs, 2) })],
    [localText('player:delivery'), diagnosticValue('delivery', stats.streamStripStats?.deliveryMode)],
    [localText('player:fallback'), diagnosticValue('fallback', stats.streamStripStats?.fallbackReason)],
    [localText('player:strippedBytes'), stats.streamStripStats?.strippedBytes],
    [localText('player:receivedBytes'), stats.streamStripStats?.retainedBytes],
    [localText('player:strippedTracks'), stats.streamStripStats?.strippedTracks],
    [localText('player:savedBandwidth'), stats.streamStripStats?.retainedBytes && stats.streamStripStats.strippedBytes !== undefined
      ? formatMeasurement(stats.streamStripStats.strippedBytes / (stats.streamStripStats.retainedBytes + stats.streamStripStats.strippedBytes), formatLocale, 1, 'percent') : undefined],
  ] : [];
  return <>
    <SettingSwitch label={t('player:statistics')} checked={open} onChange={setOpen} />
    {open && stage?.current && createPortal(<div className="player-diagnostics playback-stats" aria-label={t('player:statistics')}>
      {error ? <p role="status">{t('player:stateUnavailable')}</p> : <dl>{rows.filter(([, value]) => value != null && value !== '').map(([name, value]) =>
        <div key={name}><dt>{name}</dt><dd>{typeof value === 'number' ? metric(value) : value}</dd></div>)}</dl>}
    </div>, stage.current)}
  </>;
}
