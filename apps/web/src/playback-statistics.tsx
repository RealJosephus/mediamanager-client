import { diagnosticValue, formatMeasurement, message as localText } from '@mediamanager/i18n';
import { diagnosticId, streamMetrics, liveMediaMetrics, useLiveMedia } from '@mediamanager/app-state/video';
import { useState, type Ref } from 'react';
import { PlaybackInfo, playbackRows } from './playback-info';
import { useClosePlayerPanel, usePanelStage } from './player-panels';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import type { SourceStreamStripStats } from '@mediamanager/plugin-sdk';

export interface PlaybackStatistics {
  pipeline: string;
  fallback?: string;
  mediaType?: string;
  videoCodec?: string;
  videoDecoder?: string;
  audioDecoder?: string;
  videoRenderer?: string;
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
  audioTrack?: string;
  quality?: string;
  rendition?: string;
}

interface StatisticsProps {
  read(): PlaybackStatistics | Promise<PlaybackStatistics>;
  toggleRef?: Ref<() => void>;
  source?: string;
  stream?: StreamSummary;
  live?: { id: string; read(id: string): Promise<import('@mediamanager/plugin-sdk').SourceLiveMedia | undefined> };
}

export function StatisticsPanel({ read, source, stream, live, toggleRef }: StatisticsProps) {
  const t = useMessages();
  const stage = usePanelStage(), closePanel = useClosePlayerPanel();
  const { formatLocale } = useDeviceFormats();
  const [visible, setVisible] = useState(false);
  const input = useLiveMedia(visible ? live?.id : undefined, live?.read);
  const metric = (value: number, precision?: number) => formatMeasurement(value, formatLocale, precision);
  return <PlaybackInfo stage={stage} read={read} metric={metric} label={t('player:statistics')} toggleRef={toggleRef}
    closeLabel={t('player:closePanel')} closeSettings={closePanel} onVisibilityChange={live ? setVisible : undefined}
    unavailable={t('player:stateUnavailable')} rows={stats => [
      ...playbackRows({ ...stats, fallback: diagnosticValue('fallback', stats.fallback),
        hardwareDecoder: diagnosticValue('decoder', stats.hardwareDecoder) },
        source ?? t('player:localFile'), key => t(`player:${key}`), metric),
      [t('player:videoDecoder'), stats.videoDecoder], [t('player:audioDecoder'), stats.audioDecoder],
      [t('player:videoRenderer'), stats.videoRenderer],
      [t('library:quality'), stream?.quality], [localText('player:rendition'), stream?.rendition],
      [t('player:mediaType'), stats.mediaType], [t('player:gpuContext'), stats.context],
      [t('diagnostics:outputTransfer'), diagnosticValue('color', stats.transfer)],
      [t('diagnostics:space'), diagnosticValue('color', stats.colorMatrix)],
      [t('diagnostics:range'), diagnosticValue('color', stats.colorLevels)],
      [t('diagnostics:primaries'), diagnosticValue('color', stats.colorPrimaries)],
      [t('player:headsetCompute'), stats.headsetCompute],
      [localText('player:audioOutput'), stats.audioOutput], [localText('player:audioFormat'), stats.audioFormat],
      [t('player:audioTrack'), stream?.audioTrack ?? stats.audioTrack],
      [t('player:syncError'), stats.syncErrorMs === undefined ? undefined : t('player:milliseconds', { value: (stats.syncErrorMs > 0 ? '+' : '') + metric(stats.syncErrorMs, 2) })],
      ...streamMetrics(stats.streamStripStats, formatLocale),
      ...liveMediaMetrics(input, formatLocale),
      [localText('player:slot'), diagnosticId(stream?.slotId)], [localText('player:mediaSourceId'), diagnosticId(stream?.mediaSourceId)],
    ]} />;
}
