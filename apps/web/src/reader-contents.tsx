import type { Chapter } from '@mediamanager/app-state/reading';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icon';
import { useModal } from './modal';
import type { PdfReader } from './pdf-reader';

export default function Contents({ close, choose, chapters, pdf, page }: {
  close(): void; choose(target: Chapter['target']): void; chapters?: readonly Chapter[]; pdf?: PdfReader; page?: number;
}) {
  const t = useMessages(), dialog = useRef<HTMLDialogElement>(null);
  const [bookmarks, setBookmarks] = useState<Chapter[]>(), [failed, setFailed] = useState(false);
  const [query, setQuery] = useState(''), [limit, setLimit] = useState(100);
  useModal(dialog, undefined, true, 'drawer');
  useEffect(() => {
    let active = true;
    if (pdf) void pdf.outline().then(items => { if (active) setBookmarks(items); }, () => {
      if (active) { setFailed(true); setBookmarks([]); }
    });
    return () => { active = false; };
  }, [pdf]);
  const all = chapters ?? bookmarks;
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle ? all?.filter(ch => ch.label.toLocaleLowerCase().includes(needle)) : all;
  return <dialog ref={dialog} className="reader-contents" aria-label={t('library:readerContents')}
    onClick={event => { if (event.target === dialog.current) close(); }}
    onCancel={event => { event.preventDefault(); close(); }}>
    <div>
      <header><h2>{t('library:readerContents')}</h2>
        <button className="secondary" aria-label={t('common:close')} onClick={close}><Icon name="close" /></button></header>
      {all && all.length > 20 && <input type="search" aria-label={t('reader:search')} placeholder={t('reader:search')}
        value={query} onChange={event => { setQuery(event.target.value); setLimit(100); }} />}
      {!matches ? <p role="status">{t('library:loading')}</p> : !matches.length ?
        <p role="status">{t(failed ? 'reader:bookmarkError' : needle ? 'reader:noResults' : 'reader:noBookmarks')}</p> :
        <ol>{matches.slice(0, limit).map((entry, index) => <li key={index}>
          <button className="secondary" style={{ paddingInlineStart: 12 + Math.min(entry.depth ?? 0, 7) * 14 }}
            aria-current={page === entry.target ? 'page' : undefined}
            onClick={() => { close(); choose(entry.target); }}>
            <bdi>{entry.label}</bdi>
            {page !== undefined && typeof entry.target === 'number' && <span>{entry.target + 1}</span>}
          </button>
        </li>)}
        {limit < matches.length && <li><button className="secondary" onClick={() => setLimit(limit + 100)}>{t('reader:more')}</button></li>}</ol>}
    </div>
  </dialog>;
}
