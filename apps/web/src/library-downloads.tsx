import { useBackAction } from '@mediamanager/app-state/back-stack';
import { formatMeasurement } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, LibraryMovie, openLibrarySource } from './library-source';
import { downloadChannel, type DownloadEntry, type DownloadItem } from './offline-media';
import { OfflinePlayback, openOfflineFile } from './offline-playback';
import { ChoiceMenu } from './selection-controls';
import { Confirmation } from './modal';
import { IconButton, LibraryHeading } from './library-heading';
import { formatBytes, formatTransferSize } from './download-size';
import { EmptyState } from './empty-state';
import { MediaProgress } from './media-progress';
import { RetainedPage } from './retained-page';
import './library-downloads.css';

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

export function LibraryDownloads({ source, playback, slots, slot, choose, close, starting, startFailed, settings }: {
  settings?: DownloadItem['playbackSettings'];
  source: Source; playback?: LibraryPlaybackBackend; slots: readonly ConnectionSlot[]; slot: ConnectionSlot; choose(slotId: string): void; close(): void;
  starting: boolean; startFailed?: { item: DownloadItem; retry(): void };
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const accounts = accountChoices(slots, formatLocale);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const [entries, setEntries] = useState<DownloadEntry[]>();
  const [playing, setPlaying] = useState<{ file?: File; item: DownloadItem }>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState<string>();
  const [opening, setOpening] = useState<string>();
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
      setLoadFailed(false);
      setEntries(next);
      setPlaying(current => next.some(entry => entry.state === 'ready' && current?.item.itemId === entry.item.itemId
        && current.item.versionId === entry.item.versionId) ? current : undefined);
    } catch {
      if (active.current && request === revision.current) { setPlaying(undefined); setEntries([]); setLoadFailed(true); }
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

  function manage(key: string, work: Promise<unknown>) {
    setActionFailed(undefined);
    void work.catch(() => { if (active.current) setActionFailed(key); }).finally(() => { if (active.current) void refresh(); });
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
  const status = { downloading: 'library:downloading', preparing: 'library:downloadPreparing', paused: 'library:downloadPaused',
    ready: 'library:downloadReady', failed: 'library:downloadFailed' } as const;
  const failure = { space: 'library:downloadSpace', missing: 'library:downloadMissing', decoder: 'library:downloadDecoder', forbidden: 'library:downloadForbidden',
    response: 'library:downloadResponse', request: 'library:downloadRequest' } as const;
  return <>
    <RetainedPage active={!playing}>
      <section className="server-library library-page download-page">
        <LibraryHeading title={t('library:downloads')} heading={heading} action={{ run: close, ref: closeButton }}>
          {accounts.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} hideLabel value={slot.slotId} choices={accounts} onChange={choose} />}
        </LibraryHeading>
        {!loadFailed && startFailed && <EmptyState icon="download" role="alert" title={t('library:downloadError')} hint={startFailed.item.title}>
          <button className="secondary" onClick={startFailed.retry}>{t('common:retry')}</button>
        </EmptyState>}
        {loadFailed ? <EmptyState icon="download" role="alert" title={t('library:downloadError')}>
          <button className="secondary" onClick={() => void refresh()}>{t('common:retry')}</button>
        </EmptyState> : !entries || starting && !entries.length ? <p role="status">{t('library:loading')}</p>
          : !entries.length ? !startFailed && <EmptyState icon="download" title={t('library:noDownloads')} />
          : <ul ref={list} className="download-list">{entries.map(entry => {
            const { item, bytes, total, state, error } = entry;
            const key = JSON.stringify([item.itemId, item.versionId]);
            const ready = state === 'ready';
            const running = state === 'downloading' || state === 'preparing';
            const edition = item.edition !== item.title && item.edition;
            const name = edition ? item.title + ' · ' + edition : item.title;
            const partial = !ready && !!total && bytes < total;
            const showBar = running || partial && bytes > 0;
            return <li key={key} data-state={state} aria-busy={opening === key}>
              <IconButton className={'download-toggle' + (ready ? ' play-disc' : '')} data-item-key={key}
                icon={ready ? 'play' : running ? 'pause' : error ? 'reload' : 'download'}
                label={t(ready ? 'library:playOffline' : running ? 'common:pause' : 'library:resumeDownload')}
                aria-description={name} aria-disabled={!!opening} onClick={() => {
                  if (ready) {
                    setOpening(key);
                    manage(key, openOfflineFile(source, item).then(result => {
                      if (active.current) setPlaying(result);
                    }).finally(() => { if (active.current) setOpening(undefined); }));
                  } else {
                    manage(key, running ? source.call('pauseDownload', item) : source.call('resumeDownload', item));
                  }
                }} />
              <div className="download-info">
                <strong dir="auto" title={item.title}>{item.title}</strong>
                {edition && <bdi title={edition}>{edition}</bdi>}
                <div className="download-status">
                  <span>{t(status[state])}{partial && <> <bdi>{formatMeasurement(bytes / total, formatLocale, 0, 'percent')}</bdi></>}</span>
                  {(bytes > 0 || !!total) && <bdi>{formatTransferSize(bytes, ready ? undefined : total, formatLocale)}</bdi>}
                </div>
                {showBar && <MediaProgress label={t('library:downloadProgress')} value={bytes} total={state === 'preparing' ? null : total} />}
                {error && <span role="status">{t(failure[error])}</span>}
                {actionFailed === key && <span role="alert">{t('library:downloadError')}</span>}
              </div>
              <IconButton icon="trash" aria-disabled={!!opening} label={t(ready ? 'library:removeDownload' : 'library:cancelDownload')} aria-description={name}
                onClick={() => { setRemoveFailed(false); setConfirm(entry); }} />
            </li>;
          })}</ul>}
        {confirm && <Confirmation title={t(confirm.state === 'ready' ? 'library:confirmRemoveDownload' : 'library:confirmCancelDownload')}
          cancelLabel={t('library:keepDownload')} busy={removing} onCancel={() => setConfirm(undefined)}
          action={{ label: t(confirm.state === 'ready' ? 'library:removeDownload' : 'library:cancelDownload'), danger: true, disabled: selected < 0, run: remove }}>
          <p><bdi>{accounts.find(choice => choice.value === slot.slotId)?.label}</bdi></p>
          <p><bdi>{confirm.item.title}</bdi>{confirm.item.edition !== confirm.item.title && <> · <bdi>{confirm.item.edition}</bdi></>}
            {' · '}<bdi>{formatBytes(entries?.[selected]?.bytes ?? confirm.bytes, formatLocale)}</bdi></p>
          {!removing && (selected < 0 || removeFailed) && <p role="alert">
            {t(selected < 0 ? 'library:downloadChanged' : 'library:downloadError')}</p>}
        </Confirmation>}
      </section>
    </RetainedPage>
    {playing && <OfflinePlayback playback={playback} file={playing.file} backLabel={t('library:backToDownloads')}
      item={{ ...playing.item, playbackSettings: settings ?? playing.item.playbackSettings }} source={source} back={() => setPlaying(undefined)} />}
  </>;
}
