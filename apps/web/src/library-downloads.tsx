import { useBackAction } from '@mediamanager/app-state/back-stack';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import type { DownloadEntry, DownloadItem } from './offline-media';
import { downloadSequence, type DownloadSelection } from '@mediamanager/app-state/offline-editions';
import { downloadStatus, matchesDownload, transferring, useDownloadEntries, type DownloadTarget } from './download-entries';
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
  starting: boolean; startFailed?: { item: DownloadItem; reason: 'parts' | 'forbidden' | 'request'; retry(): void };
  repair(selection: DownloadSelection): void;
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const accounts = accountChoices(slots, formatLocale);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const [playing, setPlaying] = useState<{ file?: File; item: DownloadItem }>();
  const { entries, failed: loadFailed, refresh, retry, retrying } = useDownloadEntries(source, [slot.slotId], () => setPlaying(undefined));
  const [checkFailed, setCheckFailed] = useState(false);
  const [checkRevision, checkAgain] = useState(0);
  useEffect(() => {
    if (source.host) return;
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
  }, [source, slot.slotId, refresh, checkRevision]);
  useLayoutEffect(() => {
    if (playing && !entries?.some(entry => entry.state === 'ready' && matchesDownload(entry.item, playing.item))) setPlaying(undefined);
  }, [playing, entries]);
  const [actionFailed, setActionFailed] = useState<string>();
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

  function manage(key: string, work: Promise<unknown>) {
    setActionFailed(undefined);
    void work.catch(() => { if (active.current) setActionFailed(key); }).finally(() => { if (active.current) void refresh(); });
  }
  const selected = entries?.findIndex(entry => entry.removalRevision === confirm?.removalRevision) ?? -1;
  const toRemove = entries?.[selected] ?? confirm;
  const storedBytes = toRemove?.error === 'missing' ? 0 : toRemove?.bytes ?? 0;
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
  const failure = { space: 'library:downloadSpace', missing: 'library:downloadMissing', decoder: 'library:downloadDecoder', forbidden: 'library:downloadForbidden',
    response: 'library:downloadResponse', request: 'library:downloadRequest' } as const;
  return <>
    <RetainedPage active={!playing}>
      <section className="server-library library-page download-page">
        <LibraryHeading title={t('library:downloads')} heading={heading} action={{ run: close, ref: closeButton }}>
          {accounts.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} hideLabel value={slot.slotId} choices={accounts} onChange={choose} />}
        </LibraryHeading>
        {!loadFailed && checkFailed && <RetryNotice emptyIcon="download" message={t('library:downloadError')}
          retry={() => checkAgain(value => value + 1)} />}
        {!loadFailed && startFailed && <RetryNotice emptyIcon="download" message={t(startFailed.reason === 'parts'
          ? 'library:partsUnavailable' : startFailed.reason === 'forbidden' ? 'library:downloadForbidden' : 'library:downloadError')}
          hint={startFailed.item.title} retry={startFailed.retry} />}
        {!loadFailed && !starting && !startFailed && entries?.map(entry => {
          const { item } = entry;
          if (item.part?.number !== 1 || !downloadSequence(entry, entries).incomplete) return null;
          const partCount = item.part.count;
          return <RetryNotice key={entry.removalRevision} emptyIcon="download" message={t('library:offlinePartMissing')}
            hint={item.title + ' · ' + item.edition} retry={() => repair({ ...item, partCount })} />;
        })}
        {loadFailed ? <RetryNotice emptyIcon="download" message={t('library:downloadError')} pending={retrying} retry={retry} />
          : !entries || starting && !entries.length ? <p role="status">{t('library:loading')}</p>
          : !entries.length ? !startFailed && <EmptyState icon="download" title={t('library:noDownloads')} />
          : <MediaFileList ref={list} className="download-list">{entries.map((entry, index) => {
            const { item, bytes, total, state, error } = entry;
            const key = JSON.stringify([item.itemId, item.versionId]);
            const ready = state === 'ready';
            const running = transferring(entry);
            const id = listId + '-' + index;
            const problem = error ? t(failure[error]) : actionFailed === key ? t('library:downloadError') : undefined;
            const description = problem ? id + ' ' + id + '-error' : id;
            const partial = !ready && error !== 'missing' && !!total && bytes < total;
            const showBar = running || partial && bytes > 0;
            const label = t(ready ? 'library:playOffline' : running ? 'common:pause' : error ? 'common:retry' : 'library:resumeDownload');
            return <MediaFileRow key={key} itemKey={key} data-state={state} aria-busy={opening === key}
              title={item.title} subtitle={item.part ? item.edition + ' · ' + t('library:downloadPart',
                { part: item.part.number, total: item.part.count }) : item.edition} toggleOnly={!ready} labelId={id}
              artwork={ready ? undefined : <Icon name={running ? 'pause' : error ? 'reload' : 'download'} size={20} />}
              action={{ title: label, 'aria-label': label, 'aria-describedby': description, 'aria-disabled': !!opening,
                onClick: () => {
                  if (opening) return;
                  if (ready) {
                    setOpening(key);
                    manage(key, openOfflineFile(source, item).then(result => {
                      if (active.current) setPlaying(result);
                    }).finally(() => { if (active.current) setOpening(undefined); }));
                  } else {
                    manage(key, running ? source.call('pauseDownload', item) : source.call('resumeDownload', item));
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
