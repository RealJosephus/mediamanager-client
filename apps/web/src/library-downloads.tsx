import { useBackAction } from '@mediamanager/app-state/back-stack';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, LibraryMovie, openLibrarySource } from './library-source';
import { downloadChannel, type DownloadEntry, type DownloadItem } from './offline-media';
import { OfflinePlayback } from './offline-playback';
import { ChoiceMenu } from './selection-controls';
import { Modal } from './modal';
import { LibraryHeading } from './library-heading';

type Source = ReturnType<typeof openLibrarySource>;

export function downloadableEdition(movie: LibraryMovie): DownloadItem | undefined {
  const version = movie.versions.find(version => version.id === movie.versionId);
  if (!movie.slotId || movie.missing || movie.protectedContent || version?.downloadable !== true) return;
  const container = version.container?.split(',')[0]?.trim().toLowerCase();
  // Persist display and playback metadata only. Catalog details can also contain signed image/preview URLs.
  const settings = movie.playbackSettings;
  return { slotId: movie.slotId, itemId: movie.id, versionId: version.id, title: movie.title, edition: version.name, spoilerHidden: movie.spoilerHidden,
    playbackSettings: settings && { skipBackSeconds: settings.skipBackSeconds, skipForwardSeconds: settings.skipForwardSeconds,
      introSkip: settings.introSkip, outroSkip: settings.outroSkip, previewSkip: settings.previewSkip, recapSkip: settings.recapSkip,
      commercialSkip: settings.commercialSkip, showSubtitlesOnSkipBack: settings.showSubtitlesOnSkipBack },
    extension: container === 'matroska' ? 'mkv' : container && /^[a-z0-9]+$/.test(container) ? container : undefined,
    type: movie.type, duration: version.duration, position: version.position,
    segments: (version.segments ?? movie.segments)?.map(({ kind, start, end, label, inferredEnd }) => ({ kind, start, end, label, inferredEnd })),
    chapters: version.chapters.map(({ start, title }) => ({ start, title })) };
}

function formatBytes(bytes: number, locale: string) {
  const unit = bytes >= 1e9 ? 'gigabyte' : bytes >= 1e6 ? 'megabyte' : bytes >= 1e3 ? 'kilobyte' : 'byte';
  const scale = { gigabyte: 1e9, megabyte: 1e6, kilobyte: 1e3, byte: 1 }[unit];
  return new Intl.NumberFormat(locale, { style: 'unit', unit, maximumFractionDigits: 1 }).format(bytes / scale);
}

export function LibraryDownloads({ source, playback, slots, slot, choose, close, startFailed, settings }: {
  settings?: DownloadItem['playbackSettings'];
  source: Source; playback?: LibraryPlaybackBackend; slots: readonly ConnectionSlot[]; slot: ConnectionSlot; choose(slotId: string): void; close(): void; startFailed: boolean;
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const accounts = accountChoices(slots, formatLocale);
  const byteSize = (value: number) => formatBytes(value, formatLocale);
  const [entries, setEntries] = useState<DownloadEntry[]>();
  const [playing, setPlaying] = useState<{ file?: File; item: DownloadItem }>();
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState<DownloadEntry>();
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const active = useRef(true);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const next = await source.call('listDownloads', slot.slotId);
      if (!active.current || request !== revision.current) return;
      setEntries(next);
      setPlaying(current => next.some(entry => entry.state === 'ready' && current?.item.itemId === entry.item.itemId
        && current.item.versionId === entry.item.versionId) ? current : undefined);
    } catch {
      if (active.current && request === revision.current) { setPlaying(undefined); setEntries([]); setError(true); }
    }
  }, [source, slot.slotId]);
  useEffect(() => {
    active.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(downloadChannel) : undefined;
    if (channel) channel.onmessage = ({ data }) => {
      if (data?.slotId !== slot.slotId) return;
      if (data.type === 'interrupt' && !data.owner) setPlaying(undefined);
      if (data.type === 'change' && !timer) timer = setTimeout(() => { timer = undefined; void refresh(); }, 100);
    };
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', visible);
    void refresh();
    return () => {
      active.current = false;
      clearTimeout(timer);
      channel?.close();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh, slot.slotId]);
  // A killed worker releases its Web Lock without being able to announce the pause.
  useEffect(() => {
    if (!source.host && !entries?.some(entry => entry.state === 'downloading' || entry.state === 'preparing')) return;
    const busy = entries?.some(entry => entry.state === 'downloading' || entry.state === 'preparing');
    const timer = setTimeout(() => void refresh(), source.host && busy ? 700 : 2500);
    return () => clearTimeout(timer);
  }, [entries, refresh]);

  function manage(work: Promise<unknown>) {
    setError(false);
    void work.catch(() => { if (active.current) setError(true); }).finally(() => { if (active.current) void refresh(); });
  }
  const selected = entries?.findIndex(entry => entry.removalRevision === confirm?.removalRevision) ?? -1;
  const removed = useRef<{ index: number; revision: string } | null>(null);
  useLayoutEffect(() => {
    const target = removed.current;
    if (!target || confirm || entries?.some(entry => entry.removalRevision === target.revision)) return;
    removed.current = null;
    if (document.querySelector('dialog[open]')) return;
    const rows = list.current?.children;
    const neighbor = rows?.item(Math.min(target.index, rows.length - 1));
    (neighbor?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? closeButton.current)?.focus();
  }, [confirm, entries]);
  async function remove() {
    if (!confirm || removing || selected < 0 || slot.slotId !== confirm.item.slotId) return;
    setRemoving(true);
    setRemoveFailed(false);
    try {
      await source.call('removeDownload', confirm.item, confirm.removalRevision);
      if (!active.current) return;
      await refresh();
      if (!active.current) return;
      removed.current = { index: selected, revision: confirm.removalRevision };
      setConfirm(undefined);
    } catch {
      if (active.current) { setRemoveFailed(true); void refresh(); }
    } finally { if (active.current) setRemoving(false); }
  }
  useBackAction('page', close);
  if (playing) return <OfflinePlayback playback={playback} file={playing.file} item={{ ...playing.item, playbackSettings: settings ?? playing.item.playbackSettings }} source={source} back={() => setPlaying(undefined)} />;
  const status = { downloading: 'library:downloading', preparing: 'library:downloadPreparing', paused: 'library:downloadPaused',
    ready: 'library:downloadReady', failed: 'library:downloadFailed' } as const;
  const failure = { space: 'library:downloadSpace', missing: 'library:downloadMissing', decoder: 'library:downloadDecoder', forbidden: 'library:downloadForbidden',
    response: 'library:downloadResponse', request: 'library:downloadRequest' } as const;
  return <section className="server-library library-page">
    <LibraryHeading title={t('library:downloads')} action={{ label: t('library:musicBack'), run: close, ref: closeButton }}>
      {accounts.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} hideLabel value={slot.slotId} choices={accounts} onChange={choose} />}
    </LibraryHeading>
    {entries === undefined ? <p role="status">{t('library:loading')}</p> : !entries.length ? <p>{t('library:noDownloads')}</p>
      : <ul ref={list} className="sources-list">{entries.map(({ item, bytes, total, state, error, removalRevision }) => <li key={JSON.stringify([item.itemId, item.versionId])}>
        <div className="source-meta"><strong dir="auto">{item.title}</strong>
          {item.edition !== item.title && <span dir="auto">{item.edition}</span>}
          <span>{t(status[state])} · {byteSize(bytes)}{total !== null ? ' / ' + byteSize(total) : ''}</span>
          {state === 'downloading' && <progress aria-label={t('library:downloadProgress')} value={total ? bytes : undefined} max={total ?? undefined} />}
          {error && <span role="status">{t(failure[error])}</span>}
        </div>
        <div className="source-actions">
          {state === 'ready' && <button className="primary" onClick={() => manage(source.call('openDownloadedFile', item)
            .then(result => { if (active.current) setPlaying(result); }))}>{t('library:playOffline')}</button>}
          {(state === 'downloading' || state === 'preparing') && <button className="secondary"
            onClick={() => manage(source.call('pauseDownload', item))}>{t('common:pause')}</button>}
          {(state === 'paused' || state === 'failed') && <button className="secondary"
            onClick={() => manage(source.call('resumeDownload', item))}>{t('library:resumeDownload')}</button>}
          <button className="secondary" onClick={() => { setRemoveFailed(false); setConfirm({ item, bytes, total, state, error, removalRevision }); }}>
            {t(state === 'ready' ? 'library:removeDownload' : 'library:cancelDownload')}</button>
        </div></li>)}</ul>}
    {(error || startFailed) && <p className="error" role="alert">{t('library:downloadError')}</p>}
    {confirm && <Modal alert title={t(confirm.state === 'ready' ? 'library:confirmRemoveDownload' : 'library:confirmCancelDownload')}
      onCancel={() => { if (!removing) setConfirm(undefined); }}>
      <p><bdi>{accounts.find(choice => choice.value === slot.slotId)?.label}</bdi></p>
      <p><bdi>{confirm.item.title}</bdi>{confirm.item.edition !== confirm.item.title && <> · <bdi>{confirm.item.edition}</bdi></>}
        {' · '}{byteSize(entries?.[selected]?.bytes ?? confirm.bytes)}</p>
      {!removing && (selected < 0 || removeFailed) && <p role="alert">
        {t(selected < 0 ? 'library:downloadChanged' : 'library:downloadError')}</p>}
      <div className="source-actions">
        <button className="secondary" disabled={removing} onClick={() => setConfirm(undefined)}>{t('common:cancel')}</button>
        <button disabled={removing || selected < 0} onClick={() => void remove()}>
          {t(confirm.state === 'ready' ? 'library:removeDownload' : 'library:cancelDownload')}</button>
      </div>
    </Modal>}
  </section>;
}
