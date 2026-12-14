import type { Chapter } from '@mediamanager/app-state/reading';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useState, type RefObject } from 'react';
import { AnchoredPopover } from './selection-controls';
import type { PdfReader } from './pdf-reader';

export default function Contents({ trigger, close, choose, chapters, pdf, page }: {
  trigger: RefObject<HTMLButtonElement | null>;
  close(): void; choose(target: Chapter['target']): void; chapters?: readonly Chapter[]; pdf?: PdfReader; page?: number;
}) {
  const t = useMessages();
  const [bookmarks, setBookmarks] = useState<Chapter[]>(), [failed, setFailed] = useState(false);
  const [query, setQuery] = useState(''), [limit, setLimit] = useState(100);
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
  return <AnchoredPopover title={t('library:readerContents')} trigger={trigger} align="end"
    width={380} maxHeight={580} className="reader-contents" onClose={close}>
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
  </AnchoredPopover>;
}
