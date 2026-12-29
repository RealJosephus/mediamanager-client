import { useMessages } from '@mediamanager/i18n/react';
import { matchesDownload, useDownloadEntries, type DownloadTarget } from './download-entries';
import { downloadStatus } from '@mediamanager/app-state/offline-model';
import { downloadSequence } from '@mediamanager/app-state/offline-editions';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import type { openLibrarySource } from './library-source';

/** Reopening an existing transfer must never resume it without a separate user action. */
export function DownloadAction({ source, target, save, manage, disabled, menu, active = true }: {
  source: ReturnType<typeof openLibrarySource>; target: DownloadTarget; save(): void;
  manage(item: DownloadTarget): void; disabled?: boolean; menu?: boolean; active?: boolean;
}) {
  const t = useMessages();
  const { entries, failed } = useDownloadEntries(source, active ? [target.slotId] : []);
  const first = entries?.find(entry => matchesDownload(entry.item, target));
  const sequence = first && entries && downloadSequence(first, entries);
  const saved = sequence?.entry;
  const pending = !entries;
  const label = sequence?.incomplete ? t('library:downloads') + ' · ' + t('library:downloadIncomplete')
    : saved ? t('library:downloads') + ' · ' + t(downloadStatus[saved.state])
    : failed ? t('library:downloads') : t('library:saveOffline');
  const open = () => {
    if (pending) return;
    if (saved || failed) manage(saved?.item ?? target);
    else save();
  };
  if (menu) return <button type="button" className="mm-scope-item" disabled={disabled}
    aria-disabled={pending || undefined} aria-busy={pending || undefined} onClick={open}>
    <Icon name="download" size={17} />
    <span className="mm-scope-item-title">{label}</span>
  </button>;
  const badge = sequence?.incomplete ? 'warning' : saved?.state === 'ready' ? 'check' : saved?.state === 'paused' ? 'pause'
    : saved?.state === 'failed' || failed ? 'warning' : 'history';
  return <IconButton className="secondary detail-action download-action" icon="download" label={label}
    disabled={disabled} aria-disabled={pending || undefined} aria-busy={pending || undefined}
    data-detail-entry="download" data-state={saved?.state} onClick={open}
    badge={(saved || failed) && <span className="download-badge"><Icon name={badge} size={12} /></span>} />;
}
