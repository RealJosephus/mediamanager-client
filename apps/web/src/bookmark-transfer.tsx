import { useRef, useState } from 'react';
import { message as t } from '@mediamanager/i18n';
import type { WorkspaceAction, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { bookmarkHtml, readBookmarks, type BookmarkPreview } from './bookmark-file';
import type { Execute } from './workspace-chrome';
import { Icon } from './icon';

export function BookmarkTransfer({ snapshot, action, run }: {
  snapshot: WorkspaceSnapshot; action: WorkspaceAction; run: Execute;
}) {
  const { bookmarks, bookmarkFolders = [] } = snapshot;
  const file = useRef<HTMLInputElement>(null);
  const [preview, show] = useState<{ name: string; data: BookmarkPreview }>();
  const [feedback, report] = useState<{ text: string; error?: boolean }>();
  const [pending, busy] = useState(false);

  async function choose(source: File) {
    busy(true);
    report(undefined);
    try { show({ name: source.name, data: await readBookmarks(source, bookmarks, bookmarkFolders) }); }
    catch (error) {
      report({ error: true, text: error instanceof Error && error.message === 'size' ?
        t('workspace:bookmarkLarge') : t('workspace:bookmarkFormat') });
    } finally { busy(false); }
  }

  async function accept() {
    if (!preview || pending) return;
    busy(true);
    try {
      if (await run({ ...action, payload: { ...action.payload, items: preview.data.items, folders: preview.data.folders } })) {
        show(undefined);
        report({ text: t('workspace:bookmarkAdded') });
      }
    } finally { busy(false); }
  }

  async function download() {
    report(undefined);
    try {
      const now = new Date();
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, '0')).join('_');
      const archive = new File([bookmarkHtml(bookmarks, bookmarkFolders)], 'bookmarks_' + date + '.html',
        { type: 'text/html;charset=utf-8' });
      if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [archive] })) {
        await navigator.share({ files: [archive] });
        return;
      }
      const url = URL.createObjectURL(archive);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = archive.name;
        link.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 30000); }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) report({ error: true, text: t('workspace:bookmarkFailed') });
    }
  }

  const count = (value: number) => value.toLocaleString();
  return <div className="bookmark-transfer">
    <input type="file" hidden ref={file} accept=".htm,.html,text/html" onChange={event => {
      const selected = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (selected) void choose(selected);
    }} />
    {preview ? <div className="bookmark-preview">
      <strong><bdi>{preview.name}</bdi></strong>
      <dl>
        <dt>{t('workspace:bookmarkCount')}</dt><dd>{count(preview.data.items.length)}</dd>
        <dt>{t('workspace:bookmarkFolders')}</dt><dd>{count(preview.data.folders.length)}</dd>
        {!!preview.data.skipped && <><dt>{t('workspace:bookmarkSkip')}</dt><dd>{count(preview.data.skipped)}</dd></>}
      </dl>
      {preview.data.items.slice(0, 3).map((item, index) => <p key={index}><bdi>{item.title}</bdi>
        <small><bdi>{[...item.path, new URL(item.url).host].join(' / ')}</bdi></small></p>)}
      <div>
        <button type="button" className="secondary" disabled={pending} onClick={() => show(undefined)}>{t('common:cancel')}</button>
        <button type="button" className="primary" disabled={pending || !preview.data.items.length && !preview.data.folders.length}
          onClick={accept}>{t('workspace:bookmarkImport')}</button>
      </div>
    </div> : <div>
      <button className="secondary" type="button" disabled={pending} onClick={() => file.current?.click()}>
        <Icon name="folder" size={16} />{t('workspace:bookmarkImport')}
      </button>
      <button className="secondary" type="button" disabled={pending || !bookmarks.length && !bookmarkFolders.length} onClick={download}>
        <Icon name="download" size={16} />{t('workspace:bookmarkExport')}
      </button>
    </div>}
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </div>;
}
