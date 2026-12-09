import { useMessages } from '@mediamanager/i18n/react';
import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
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
    const resize = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? 0));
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
          }, event => keyboard.current(event));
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
  }, [book]);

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
    let url: string | undefined;
    setBusy(true);
    void (async () => {
      try {
        if (reader.mode === 'pdf') await reader.book.load(page, host, Math.max(160, Math.floor(width * zoom / 100)), signal);
        else {
          const blob = await reader.book.load(page, signal);
          signal.throwIfAborted();
          url = URL.createObjectURL(blob);
          const image = new Image();
          image.src = url;
          image.alt = t('library:readerPageImage', { page: page + 1 });
          await image.decode();
          signal.throwIfAborted();
          host.replaceChildren(image);
        }
        host.scrollTo(0, 0);
        const previous = acceptedPage.current;
        acceptedPage.current = page;
        remember({ page, pageCount: reader.book.count }, previous !== undefined && previous !== page);
      } catch {
        if (!signal.aborted) setError('library:readerError');
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    })();
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [reader, page, width, zoom, t]);

  function navigate(forward: boolean) {
    if (!reader || busy) return;
    if (reader.mode === 'epub') {
      const go = forward ? reader.book.view.next() : reader.book.view.prev();
      void go.catch(() => setError('library:readerError'));
    } else setPage(value => Math.max(0, Math.min(reader.book.count - 1, value + (forward ? 1 : -1))));
  }
  keyboard.current = event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
      (event.target as Element | null)?.closest?.('input,button,[role=option],a,textarea,select')) return;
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
  const total = reader?.mode === 'epub' ? undefined : reader?.book.count;
  const toc: { value: string; label: string }[] = [];
  function collect(entries: EpubReader['toc'], depth = 0) {
    for (const entry of entries) {
      if (entry.href && entry.label) toc.push({ value: entry.href, label: '\u00a0'.repeat(depth * 2) + entry.label });
      if (entry.subitems) collect(entry.subitems, depth + 1);
    }
  }
  if (reader?.mode === 'epub') collect(reader.book.toc);
  return <article className="book-reader" aria-busy={busy} onKeyDown={event => keyboard.current(event.nativeEvent)}>
    <header className="library-heading">
      <button className="secondary" disabled={exiting} onClick={() => void exit()}>{t('library:backToBooks')}</button>
      <h1 ref={heading} tabIndex={-1} dir="auto">{book.title}</h1>
    </header>
    <div className={'reader-surface' + (book.format === 'epub' ? ' reader-epub' : '')} ref={surface} tabIndex={0} aria-label={t('library:readerContent')} />
    {reader && <div className="reader-controls">
      <button className="secondary" disabled={busy || page === 0 && reader.mode !== 'epub'} onClick={() => navigate(false)}>{t('library:readerPrevious')}</button>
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
      <button className="secondary" disabled={busy || total !== undefined && page >= total - 1} onClick={() => navigate(true)}>{t('library:readerNext')}</button>
      {toc.length > 0 && <ChoiceMenu<string> label={t('library:readerContents')} choices={toc} onChange={href => {
        if (reader.mode === 'epub') void reader.book.view.goTo(href).catch(() => setError('library:readerError'));
      }} value={undefined} />}
      {reader.mode === 'pdf' && <label>{t('library:readerZoom')}<input type="range" min="50" max="200" step="10" value={zoom}
        onChange={event => setZoom(Number(event.currentTarget.value))} /></label>}
      <button className="secondary" disabled={busy || finished} onClick={finish}>{t(finished ? 'library:readerFinished' : 'library:readerMarkFinished')}</button>
    </div>}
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
