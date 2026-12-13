import { useWindowAppearance } from './window-appearance';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePreference } from '@mediamanager/app-state/preferences';
import { pageSpread, readingColors, type ReadingTheme } from '@mediamanager/app-state/reading';
import { useReaderDisplay } from './reader-display';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type RefObject } from 'react';
import type { openLibrarySource, LibraryBook } from './library-source';
import type { ComicReader } from './comic-reader';
import type { PdfReader } from './pdf-reader';
import { ChoiceMenu } from './selection-controls';

type EpubReader = Awaited<ReturnType<typeof import('./epub-reader').openEpub>>;
type Reader = { mode: 'epub'; book: EpubReader } | { mode: 'pdf'; book: PdfReader } | { mode: 'comic'; book: ComicReader };
interface PasswordPrompt { wrong: boolean; resolve(value: string): void; reject(reason: Error): void }

export default function BookReader({ book, source, release, back }: {
  book: LibraryBook;
  source: ReturnType<typeof openLibrarySource>;
  release: RefObject<(() => Promise<boolean>) | null>;
  back(): void;
}) {
  const t = useMessages(), surface = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const passwordDialog = useRef<HTMLDialogElement>(null), promptRef = useRef<PasswordPrompt | undefined>(undefined);
  const [prompt, setPrompt] = useState<PasswordPrompt>();
  const [reader, setReader] = useState<Reader>();
  const [error, setError] = useState<'library:readerError' | 'library:readerProgressError'>();
  const [busy, setBusy] = useState(true), [exiting, setExiting] = useState(false);
  const [page, setPage] = useState(book.format === 'epub' ? 0 : book.position ?? 0);
  const [fraction, setFraction] = useState(book.format === 'epub' ? book.position ?? 0 : 0);
  const [finished, setFinished] = useState(book.finished === true), [width, setWidth] = useState(0), [zoom, setZoom] = useState(100);
  const current = useRef<SourceBookProgressInput | undefined>(undefined), pending = useRef<SourceBookProgressInput | undefined>(undefined);
  const reports = useRef(Promise.resolve()), timer = useRef<number | undefined>(undefined), mounted = useRef(false);
  const acceptedPage = useRef<number | undefined>(undefined), keyboard = useRef<(event: KeyboardEvent) => void>(() => {});
  const finishedRef = useRef(book.finished === true), closeReader = useRef<(() => Promise<void>) | undefined>(undefined);

  const paperPreference = usePreference(source, 'reader_theme', 'light');
  const pageMode = usePreference(source, 'reader_spread', 'single');
  const theme = paperPreference.value, twoPages = pageMode.value === 'paired';
  const [height, setHeight] = useState(0);
  const [landscape, setLandscape] = useState(() => matchMedia('(min-width: 640px) and (orientation: landscape)').matches);
  const { stage, expanded, inactive, toggle, wake } = useReaderDisplay(reader && !busy && !prompt && !error ? book.id : null, surface);
  useWindowAppearance(expanded ? theme : undefined, inactive);
  const total = reader?.mode === 'epub' ? undefined : reader?.book.count;
  const paired = twoPages && landscape && width >= 480;
  const spread = pageSpread(page, total ?? 0, paired);
  const { paper, ink } = readingColors(theme);
  useEffect(() => {
    const media = matchMedia('(min-width: 640px) and (orientation: landscape)');
    const update = () => setLandscape(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (reader?.mode === 'epub') reader.book.appearance(theme, inactive);
  }, [reader, theme, inactive]);

  useEffect(() => {
    if (reader?.mode !== 'epub') return;
    const { renderer } = reader.book.view;
    const columns = paired ? '2' : '1';
    const columnWidth = paired ? Math.max(240, Math.floor(width / 2)) + 'px' : '720px';
    if (renderer.getAttribute('max-column-count') !== columns) renderer.setAttribute('max-column-count', columns);
    if (renderer.getAttribute('max-inline-size') !== columnWidth) renderer.setAttribute('max-inline-size', columnWidth);
  }, [reader, paired, width]);

  function flush() {
    window.clearTimeout(timer.current);
    const progress = pending.current;
    if (!progress) return reports.current;
    pending.current = undefined;
    const sent = reports.current.then(() => source.call('reportBookProgress', book.id, progress, book.slotId));
    reports.current = sent.catch(() => {
      if (!pending.current && current.current === progress) pending.current = progress;
      if (mounted.current) setError('library:readerProgressError');
    });
    return sent;
  }
  function remember(progress: SourceBookProgressInput, save: boolean) {
    const position: SourceBookProgressInput = { ...progress, finished: finishedRef.current };
    current.current = position;
    if (!save) return;
    setError(undefined);
    pending.current = position;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { void flush().catch(() => undefined); }, 500);
  }
  async function close() {
    const result = await Promise.allSettled([flush(), closeReader.current?.()]);
    if (result.some(entry => entry.status === 'rejected')) throw new Error('Cannot close reader');
    return true;
  }

  useLayoutEffect(() => {
    mounted.current = true;
    release.current = close;
    heading.current?.focus();
    const leaving = () => { void flush().catch(() => undefined); };
    window.addEventListener('pagehide', leaving);
    return () => {
      mounted.current = false;
      release.current = null;
      leaving();
      window.removeEventListener('pagehide', leaving);
    };
  }, [source, book.id, book.slotId]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const host = surface.current;
    if (!host) return;
    const resize = new ResizeObserver(entries => {
      const area = entries[0]?.contentRect;
      setWidth(Math.floor(area?.width ?? 0));
      setHeight(Math.floor(area?.height ?? 0));
    });
    resize.observe(host);
    let activeReader: Reader | undefined, closing: Promise<void> | undefined;
    const shutdown = () => closing ??= (async () => {
      controller.abort();
      resize.disconnect();
      promptRef.current?.reject(new Error('Reader closed'));
      promptRef.current = undefined;
      await activeReader?.book.close();
    })();
    closeReader.current = shutdown;
    let initialized = false;
    void (async () => {
      try {
        if (book.format === 'epub') {
          const { openEpub } = await import('./epub-reader');
          const epub = await openEpub(book, host, signal, fraction => {
            setFraction(fraction);
            remember({ fraction }, initialized);
          }, event => keyboard.current(event), wake);
          activeReader = { mode: 'epub', book: epub };
        } else if (book.format === 'pdf') {
          const { openPdf } = await import('./pdf-reader');
          const pdf = await openPdf(book, signal, wrong => new Promise((resolve, reject) => {
            if (signal.aborted) { reject(new Error('Reader closed')); return; }
            const next = { wrong, resolve, reject };
            promptRef.current = next;
            setPrompt(next);
          }));
          activeReader = { mode: 'pdf', book: pdf };
        } else {
          const { openComic } = await import('./comic-reader');
          activeReader = { mode: 'comic', book: await openComic(book, signal) };
        }
        if (signal.aborted) { await activeReader.book.close(); return; }
        if (activeReader.mode !== 'epub') {
          if (!activeReader.book.count) throw new Error('No readable pages');
          setPage(Math.max(0, Math.min(Math.floor(book.position ?? 0), activeReader.book.count - 1)));
        }
        setReader(activeReader);
        initialized = true;
        if (activeReader.mode === 'epub') setBusy(false);
      } catch {
        if (!signal.aborted) { setError('library:readerError'); setBusy(false); }
      }
    })();
    return () => { void shutdown().catch(() => undefined); };
  }, [book, wake]);

  useEffect(() => {
    if (!prompt) return;
    const dialog = passwordDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [prompt]);

  useEffect(() => {
    const host = surface.current;
    if (!reader || reader.mode === 'epub' || !host || (reader.mode === 'pdf' && width <= 0)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    setBusy(true);
    void (async () => {
      try {
        const pages = document.createDocumentFragment();
        const available = Math.max(160, Math.floor(width * zoom / (paired ? 200 : 100)));
        const limit = paired || expanded ? Math.max(1, Math.floor(height * zoom / 100)) : Infinity;
        // A solid archive can only extract one entry at a time. Publish both pages together.
        for (const index of spread.pages) {
          const leaf = document.createElement('div');
          leaf.className = 'reader-leaf';
          if (reader.mode === 'pdf') await reader.book.load(index, leaf, available, signal, limit,
            theme === 'light' ? undefined : { foreground: ink, background: paper });
          else {
            const blob = await reader.book.load(index, signal);
            signal.throwIfAborted();
            const url = URL.createObjectURL(blob);
            urls.push(url);
            const image = new Image();
            image.src = url;
            image.alt = t('library:readerPageImage', { page: index + 1 });
            await image.decode();
            leaf.append(image);
          }
          signal.throwIfAborted();
          pages.append(leaf);
        }
        host.replaceChildren(pages);
        host.scrollTo(0, 0);
        const previous = acceptedPage.current;
        acceptedPage.current = page;
        remember({ page }, previous !== undefined && previous !== page);
      } catch {
        if (!signal.aborted) setError('library:readerError');
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    })();
    return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url); };
  }, [reader, page, width, height, zoom, paired, expanded, theme, t]);

  function navigate(forward: boolean) {
    if (!reader || busy) return;
    if (reader.mode === 'epub') {
      const go = forward ? reader.book.view.next() : reader.book.view.prev();
      void go.catch(() => setError('library:readerError'));
    } else {
      const target = forward ? spread.next : spread.previous;
      if (target !== undefined) setPage(target);
    }
  }
  keyboard.current = event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || prompt) return;
    if (expanded && event.key === 'Escape' && !stage.current?.querySelector('[role=listbox]')) {
      event.preventDefault(); toggle(); return;
    }
    if ((event.target as Element | null)?.closest?.('input,button,[role=option],a,textarea,select')) return;
    if (event.key.toLowerCase() === 'f' && !event.repeat) { event.preventDefault(); toggle(); return; }
    if (event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'PageUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = event.key === 'PageDown' || (event.key === (heading.current?.closest('[dir=rtl]') ? 'ArrowLeft' : 'ArrowRight'));
      navigate(next);
    }
  };
  function passwordForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('password');
    if (prompt && typeof value === 'string') { prompt.resolve(value); promptRef.current = undefined; setPrompt(undefined); }
  }
  function finish() {
    if (!current.current) return;
    finishedRef.current = true;
    setFinished(true);
    remember(current.current, true);
    void flush().catch(() => undefined);
  }
  async function exit() {
    setExiting(true);
    try { await close(); } catch { /* The position is still retained by the source's local storage. */ }
    if (mounted.current) back();
  }
  useBackAction('stage', () => !exiting ? exit() : undefined);
  useBackAction('immersive', expanded ? toggle : undefined);
  useBackAction('confirmation', prompt ? () => {
    prompt.reject(new Error('PDF password cancelled')); promptRef.current = undefined; setPrompt(undefined);
  } : undefined);
  const toc: { value: string; label: string }[] = [];
  function collect(entries: EpubReader['toc'], depth = 0) {
    for (const entry of entries) {
      if (entry.href && entry.label) toc.push({ value: entry.href, label: '\u00a0'.repeat(depth * 2) + entry.label });
      if (entry.subitems) collect(entry.subitems, depth + 1);
    }
  }
  if (reader?.mode === 'epub') collect(reader.book.toc);
  return <article ref={stage} className={'book-reader' + (expanded ? ' expanded' : '') + (inactive ? ' inactive' : '')}
    data-paper={theme} data-theme={expanded ? theme : 'dark'} style={{ '--paper': paper, '--paper-ink': ink } as CSSProperties}
    aria-busy={busy} onKeyDown={event => keyboard.current(event.nativeEvent)}>
    <header className="library-heading">
      <button className="secondary" disabled={exiting} onClick={() => void exit()}>{t('library:backToBooks')}</button>
      <h1 ref={heading} tabIndex={-1} dir="auto">{book.title}</h1>
      <button className="secondary" aria-keyshortcuts="F" aria-pressed={expanded} onClick={toggle}>
        {expanded ? 'Exit full screen' : 'Full screen'}</button>
    </header>
    <div className={'reader-surface reader-' + (reader?.mode ?? book.format) + (paired ? ' paired' : '')} ref={surface}
      tabIndex={0} aria-label={t('library:readerContent')} />
    {reader && <div className="reader-controls">
      <button className="secondary" disabled={busy || spread.previous === undefined && reader.mode !== 'epub'} onClick={() => navigate(false)}>{t('library:readerPrevious')}</button>
      {total !== undefined ? <>
        <label>{t('library:readerPage', { total })}<input type="number" min="1" max={total} onChange={event => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isSafeInteger(next) && next >= 1 && next <= total) setPage(next - 1);
        }} value={page + 1} /></label>
      </> : <label>{t('library:readerPercent', { percent: Math.round(fraction * 100) })}<input type="range" min="0" max="1000" value={Math.round(fraction * 1000)}
        onChange={event => {
          const target = Number(event.currentTarget.value) / 1000;
          if (reader.mode === 'epub') void reader.book.view.goToFraction(target).catch(() => setError('library:readerError'));
        }} /></label>}
      <button className="secondary" disabled={busy || total !== undefined && spread.next === undefined} onClick={() => navigate(true)}>{t('library:readerNext')}</button>
      {toc.length > 0 && <ChoiceMenu<string> label={t('library:readerContents')} choices={toc} onChange={href => {
        if (reader.mode === 'epub') void reader.book.view.goTo(href).catch(() => setError('library:readerError'));
      }} value={undefined} />}
      {reader.mode !== 'comic' && <ChoiceMenu<ReadingTheme> label="Paper" value={theme} onChange={paperPreference.update}
        choices={[{ value: 'light', label: 'White' }, { value: 'sepia', label: 'Sepia' }, { value: 'dark', label: 'Dark' }]} />}
      {(reader.mode === 'epub' || (total ?? 0) > 1) && landscape && width >= 480 &&
        <button className="secondary" aria-pressed={paired} onClick={() => pageMode.update(twoPages ? 'single' : 'paired')}>Two pages</button>}
      {reader.mode === 'pdf' && <label>{t('library:readerZoom')}<input type="range" min="50" max="200" step="10" value={zoom}
        onChange={event => setZoom(Number(event.currentTarget.value))} /></label>}
      <button className="secondary" disabled={busy || finished} onClick={finish}>{t(finished ? 'library:readerFinished' : 'library:readerMarkFinished')}</button>
    </div>}
    {(paperPreference.failed || pageMode.failed) && <p className="error" role="alert">{t('common:preferenceError')}</p>}
    {error && <p className="error" role="alert">{t(error)}</p>}
    {prompt && <dialog ref={passwordDialog} className="reader-password" onCancel={() => {
      prompt.reject(new Error('PDF password cancelled')); promptRef.current = undefined; setPrompt(undefined);
    }}>
      <form onSubmit={passwordForm}>
        <label>{t(prompt.wrong ? 'library:readerWrongPassword' : 'library:readerPassword')}<input name="password" type="password" autoComplete="off" autoFocus required /></label>
        <button className="primary">{t('library:readerUnlock')}</button>
      </form>
    </dialog>}
  </article>;
}
