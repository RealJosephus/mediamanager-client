import { useBackAction } from '@mediamanager/app-state/back-stack';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import type { DownloadEntry, DownloadItem, OpenedDownload } from './offline-media';
import { downloadRepairs, type DownloadRequest } from '@mediamanager/app-state/offline-editions';
import { downloadFailure, downloadStatus, transferring } from '@mediamanager/app-state/offline-model';
import { matchesDownload, useDownloadEntries, type DownloadTarget } from './download-entries';
import { focusAndReveal } from './gamepad-navigation';
import { OfflinePlayback, openOfflineFile } from './offline-playback';
import { ChoiceMenu } from './selection-controls';
import { Confirmation } from './modal';
import { IconButton, LibraryHeading } from './library-heading';
import { formatBytes } from './download-size';
import { EmptyState, InlineError, RetryNotice } from './empty-state';
import { Icon } from './icon';
import { MediaFileList, MediaFileRow, MediaFileStatus } from './media-file-list';
import { RetainedPage } from './retained-page';
import './library-downloads.css';

type Source = ReturnType<typeof openLibrarySource>;

export function LibraryDownloads({ source, playback, slots, slot, choose, close, starting, startFailed, settings, target, repair }: {
  settings?: DownloadItem['playbackSettings']; target?: DownloadTarget;
  source: Source; playback?: LibraryPlaybackBackend; slots: readonly ConnectionSlot[]; slot: ConnectionSlot; choose(slotId: string): void; close(): void;
  starting: boolean; startFailed?: { item: DownloadRequest; reason: 'parts' | 'forbidden' | 'request' | 'download-changed'; retry(): void };
  repair(selection: DownloadRequest): void;
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const accounts = accountChoices(slots, formatLocale);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const [playing, setPlaying] = useState<{ file?: File; item: OpenedDownload }>();
  const { entries, failed: loadFailed, refresh, retry, retrying } = useDownloadEntries(source, [slot.slotId], { active: !playing });
  const [checkFailed, setCheckFailed] = useState(false);
  const [checkRevision, checkAgain] = useState(0);
  useEffect(() => {
    if (source.host || playing) return;
    let active = true, checking = false;
    async function inspect() {
      if (document.hidden || checking) return;
      checking = true;
      setCheckFailed(false);
      try {
        await source.call('verifyDownloads', slot.slotId);
        if (active) await refresh();
      } catch { if (active) setCheckFailed(true); }
      finally { checking = false; }
    }
    void inspect();
    document.addEventListener('visibilitychange', inspect);
    return () => { active = false; document.removeEventListener('visibilitychange', inspect); };
  }, [source, slot.slotId, refresh, checkRevision, playing]);
  const [actionFailed, setActionFailed] = useState<{ key: string; revision: string; reason: 'changed' | 'forbidden' | 'request' }>();
  const [opening, setOpening] = useState<string>();
  const [confirm, setConfirm] = useState<DownloadEntry>();
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const reveal = useRef(target);
  useLayoutEffect(() => {
    const item = reveal.current;
    if (!item || !entries) return;
    const index = entries.findIndex(entry => matchesDownload(entry.item, item));
    if (index < 0 && starting) return;
    reveal.current = undefined;
    const button = list.current?.children.item(index)?.querySelector<HTMLButtonElement>('[data-item-key]');
    if (button && document.activeElement === heading.current) focusAndReveal(button);
  }, [entries, starting]);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function manage(key: string, revision: string, work: Promise<unknown>, resuming = false) {
    setActionFailed(undefined);
    void work.catch(reason => {
      if (active.current) setActionFailed({ key, revision, reason: reason?.message === 'download-changed' ? 'changed'
        : resuming && reason?.message === 'forbidden' ? 'forbidden' : 'request' });
    }).finally(() => { if (active.current) void refresh(); });
  }
  const selected = entries?.findIndex(entry => entry.revision === confirm?.revision) ?? -1;
  const toRemove = entries?.[selected] ?? confirm;
  const storedBytes = toRemove?.error === 'missing' ? 0 : toRemove?.bytes ?? 0;
  const removed = useRef<{ index: number; revision: string } | null>(null);
  useLayoutEffect(() => {
    const target = removed.current;
    if (!target || confirm || entries?.some(entry => entry.revision === target.revision)) return;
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
      await source.call('removeDownload', confirm.item, confirm.revision);
      if (!active.current) return;
      await refresh();
      if (!active.current) return;
      removed.current = { index: selected, revision: confirm.revision };
      setConfirm(undefined);
    } catch {
      if (active.current) { setRemoveFailed(true); void refresh(); }
    } finally { if (active.current) setRemoving(false); }
  }
  useBackAction('page', close);
  return <>
    <RetainedPage active={!playing}>
      <section className="server-library library-page download-page">
        <LibraryHeading title={t('library:downloads')} heading={heading} action={{ run: close, ref: closeButton }}>
          {accounts.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} hideLabel value={slot.slotId} choices={accounts} onChange={choose} />}
        </LibraryHeading>
        {!loadFailed && checkFailed && <RetryNotice emptyIcon="download" message={t('library:downloadError')}
          retry={() => checkAgain(value => value + 1)} />}
        {!loadFailed && startFailed && <RetryNotice emptyIcon="download" message={t(startFailed.reason === 'download-changed'
          ? 'library:downloadChanged' : startFailed.reason === 'parts'
          ? 'library:partsUnavailable' : startFailed.reason === 'forbidden' ? 'library:downloadForbidden' : 'library:downloadError')}
          hint={startFailed.item.title} retry={() => {
            if (startFailed.reason === 'download-changed') void refresh();
            startFailed.retry();
          }} />}
        {!loadFailed && !starting && !startFailed && entries && downloadRepairs(entries).map(item =>
          <RetryNotice key={JSON.stringify([item.slotId, item.itemId, item.versionId, item.mediaSourceId])}
            emptyIcon="download" message={t('library:downloadIncomplete')}
            hint={item.title + ' · ' + item.edition} retry={() => repair(item)} />)}
        {loadFailed ? <RetryNotice emptyIcon="download" message={t('library:downloadError')} pending={retrying} retry={retry} />
          : !entries || starting && !entries.length ? <p role="status">{t('library:loading')}</p>
          : !entries.length ? !startFailed && <EmptyState icon="download" title={t('library:noDownloads')} />
          : <MediaFileList ref={list} className="download-list">{entries.map((entry, index) => {
            const { item, bytes, total, state, error } = entry;
            const key = JSON.stringify([item.slotId, item.itemId, item.versionId]);
            const ready = state === 'ready';
            const running = transferring(entry);
            const id = listId + '-' + index;
            const failed = actionFailed?.key === key && (actionFailed.reason === 'changed' || actionFailed.revision === entry.revision)
              ? actionFailed.reason : undefined;
            const problem = failed ? t(failed === 'changed' ? 'library:downloadChanged'
              : failed === 'forbidden' ? 'library:downloadForbidden' : 'library:downloadError') : error ? t(downloadFailure[error]) : undefined;
            const description = problem ? id + ' ' + id + '-error' : id;
            const partial = !ready && error !== 'missing' && !!total && bytes < total;
            const showBar = running || partial && bytes > 0;
            const retryable = error || failed === 'forbidden';
            const label = t(ready ? 'library:playOffline' : running ? 'common:pause' : retryable ? 'common:retry' : 'library:resumeDownload');
            return <MediaFileRow key={key} itemKey={key} data-state={state} aria-busy={opening === key}
              title={item.title} subtitle={item.part ? item.edition + ' · ' + t('library:downloadPart',
                { part: item.part.number, total: item.part.count }) : item.edition} toggleOnly={!ready} labelId={id}
              artwork={ready ? undefined : <Icon name={running ? 'pause' : retryable ? 'reload' : 'download'} size={20} />}
              action={{ title: label, 'aria-label': label, 'aria-describedby': description, 'aria-disabled': !!opening,
                onClick: () => {
                  if (opening) return;
                  if (ready) {
                    setOpening(key);
                    manage(key, entry.revision, openOfflineFile(source, entry).then(result => {
                      if (active.current) setPlaying(result);
                    }).finally(() => { if (active.current) setOpening(undefined); }));
                  } else {
                    manage(key, entry.revision, running ? source.call('pauseDownload', item, entry.revision)
                      : source.call('resumeDownload', item, entry.revision), !running);
                  }
                } }}
              accessory={<IconButton icon="trash" className="download-remove" aria-disabled={!!opening} label={t(ready ? 'library:removeDownload' : 'library:cancelDownload')}
                aria-describedby={description} onClick={() => { setRemoveFailed(false); setConfirm(entry); }} />}
              feedback={problem && <InlineError id={id + '-error'} role={error ? 'status' : 'alert'}>{problem}</InlineError>}>
              {(!error || error !== 'missing' && (bytes > 0 || !!total)) && <MediaFileStatus bytes={bytes}
                total={ready || state === 'preparing' ? undefined : total} progress={showBar ? t('library:downloadProgress') : undefined}>
                {!error && t(downloadStatus[state])}
              </MediaFileStatus>}
            </MediaFileRow>;
          })}</MediaFileList>}
        {confirm && <Confirmation title={t(confirm.state === 'ready' ? 'library:confirmRemoveDownload'
          : storedBytes ? 'library:confirmCancelDownload' : 'library:cancelDownload')}
          cancelLabel={t('library:keepDownload')} busy={removing} onCancel={() => setConfirm(undefined)}
          action={{ label: t(confirm.state === 'ready' ? 'library:removeDownload' : 'library:cancelDownload'), danger: true, disabled: selected < 0, run: remove }}>
          <p><bdi>{accounts.find(choice => choice.value === slot.slotId)?.label}</bdi></p>
          <p><bdi>{confirm.item.title}</bdi>{confirm.item.edition !== confirm.item.title && <> · <bdi>{confirm.item.edition}</bdi></>}
            {confirm.item.part && <> · {t('library:downloadPart', { part: confirm.item.part.number, total: confirm.item.part.count })}</>}
            {storedBytes > 0 && <> · <bdi>{formatBytes(storedBytes, formatLocale)}</bdi></>}</p>
          {!removing && (selected < 0 || removeFailed) && <p role="alert">
            {t(selected < 0 ? 'library:downloadChanged' : 'library:downloadError')}</p>}
        </Confirmation>}
      </section>
    </RetainedPage>
    {playing && <OfflinePlayback playback={playback} file={playing.file} backLabel={t('library:backToDownloads')}
      item={{ ...playing.item, playbackSettings: settings ?? playing.item.playbackSettings }} source={source} back={() => setPlaying(undefined)} />}
  </>;
}
