import type { Chapter } from '@mediamanager/app-state/reading';
import { formatMeasurement } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { RetryNotice } from './empty-state';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { LibrarySearchFields, useSearchResultFocus } from './library-search';
import { AnchoredPopover, useCenteredCurrentFocus } from './selection-controls';
import type { PdfReader } from './pdf-reader';

const batch = 100;

export default function Contents({ trigger, close, choose, chapters, pdf, page, chapter }: {
  trigger: RefObject<HTMLButtonElement | null>;
  close(): void; choose(target: Chapter['target']): void; chapters?: readonly Chapter[]; pdf?: PdfReader; page?: number;
  chapter?: Chapter['target'];
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const [bookmarks, setBookmarks] = useState<Chapter[]>(), [failed, setFailed] = useState(false);
  const retry = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [bounds, setBounds] = useState<{ start: number; end: number }>();
  const list = useRef<HTMLOListElement>(null), field = useRef<HTMLInputElement>(null);
  const focusResult = useSearchResultFocus(field, list, false);
  useEffect(() => {
    if (!pdf || bookmarks) return;
    let active = true;
    void pdf.outline().then(items => {
      if (active) { setFailed(false); setBookmarks(items); }
    }, () => {
      if (active) { setFailed(true); setBookmarks([]); }
    });
    return () => { active = false; };
  }, [pdf, bookmarks]);
  useLayoutEffect(() => { if (failed) retry.current?.focus({ preventScroll: true }); }, [failed]);
  const all = chapters ?? bookmarks;
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle ? all?.filter(ch => ch.label.toLocaleLowerCase().includes(needle)) : all;
  // A PDF bookmark remains current through the pages before the next bookmark.
  const current = pdf && page !== undefined ? all?.reduce<Chapter | undefined>((best, entry) =>
    typeof entry.target === 'number' && entry.target <= page &&
      (typeof best?.target !== 'number' || entry.target >= best.target) ? entry : best, undefined)
    : all?.find(entry => entry.target === (page ?? chapter));
  const index = current && all ? all.indexOf(current) : -1;
  const start = bounds?.start ?? (!needle && index >= batch ? index - batch / 2 : 0);
  const end = bounds?.end ?? start + batch;
  useCenteredCurrentFocus(!!matches?.length, list, String(index), !!needle);
  useLayoutEffect(() => {
    if (needle && list.current) list.current.scrollTop = 0;
  }, [needle]);

  function more(before: boolean) {
    return <li><button type="button" className="anchored-popover-item"
      onClick={() => {
        const adjacent = before ? start - 1 : end;
        setBounds(before ? { start: Math.max(0, start - batch), end } : { start, end: end + batch });
        requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>(`[data-entry="${adjacent}"]`)?.focus());
      }}>
      {t('reader:more')}<Icon name={before ? 'up' : 'down'} size={16} />
    </button></li>;
  }
  return <AnchoredPopover title={t('library:readerContents')} trigger={trigger} align="end"
    width={380} maxHeight={580} className="reader-contents" centerCompact="short" onClose={close}>
    {all && all.length > 20 && <div className="reader-find">
      <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); focusResult(true); }}>
        <LibrarySearchFields ref={field} shortcut label={t('reader:search')} value={query}
          onChange={value => { setQuery(value); setBounds(undefined); }} />
      </form>
      <IconButton icon="close" label={t('common:close')} onClick={close} />
    </div>}
    {failed ? <RetryNotice ref={retry} message={t('reader:bookmarkError')} pending={!bookmarks}
      retry={() => setBookmarks(undefined)} /> :
      !matches ? <p role="status">{t('library:loading')}</p> : !matches.length ?
      <p role="status">{t(needle ? 'reader:noResults' : 'reader:noBookmarks')}</p> :
      <ol ref={list} data-scroll="">
        {start > 0 && more(true)}
        {matches.slice(start, end).map((entry, offset) => <li key={start + offset}>
          <button type="button" className="anchored-popover-item" data-entry={start + offset}
            style={{ paddingInlineStart: `calc(var(--menu-item-padding) + ${Math.min(entry.depth ?? 0, 7) * 14}px)` }}
            aria-current={current === entry ? 'page' : undefined}
            onClick={() => { close(); choose(entry.target); }}>
            <bdi>{entry.label}</bdi>
            {page !== undefined && typeof entry.target === 'number' &&
              <span className="source-number">{formatMeasurement(entry.target + 1, formatLocale)}</span>}
            {current === entry && <Icon name="check" size={16} />}
          </button>
        </li>)}
        {end < matches.length && more(false)}
      </ol>}
  </AnchoredPopover>;
}
