import { formatMeasurement, formatReadingRange, message as localText } from '@mediamanager/i18n';
import { useWindowAppearance } from './window-appearance';
import { backStack, useBackAction } from '@mediamanager/app-state/back-stack';
import { usePreference } from '@mediamanager/app-state/preferences';
import { useReaderProgress } from '@mediamanager/app-state/reader-session';
import { pageSpread, pageTap, pageTurn, readingColors, readingTarget, spreadsEnabled, type ReadingDirection,
  type ReadingLayout, type ReadingPhase, type ReadingTheme } from '@mediamanager/app-state/reading';
import { useReaderDisplay } from './reader-display';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import type { ReaderBook } from './book-reader-io';
import Contents from './reader-contents';
import { Confirmation, InputPrompt } from './modal';
import { IconButton, LibraryHeading } from './library-heading';
import { CredentialField } from './credential-field';
import { EmptyState, InlineError, RetryNotice } from './empty-state';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { openLibrarySource } from './library-source';
import type { ComicReader } from './comic-reader';
import type { PdfReader } from './pdf-reader';
import { AnchoredPopover, rangeFillStyle, SegmentedControl } from './selection-controls';
import { useSeekRange } from './transport-gestures';

function ReadingProgress({ fraction, jump }: { fraction: number; jump(fraction: number): void }) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const { range, position, dragging } = useSeekRange(fraction * 100, 100, percent => jump(percent / 100));
  const percent = Math.round(position);
  const read = (value: number) => t('library:readerPercent', { percent: formatMeasurement(value, formatLocale) });
  const label = dragging ? formatMeasurement(position / 100, formatLocale, 0, 'percent') : read(percent);
  return <label className="reader-fraction">
    <span data-width={read(100)}>
      <bdi>{label}</bdi>
    </span>
    <input type="range" {...range} value={percent} step="1" style={rangeFillStyle(position)}
      aria-label={t('reader:percent')} aria-valuetext={label} />
  </label>;
}

function PageNumber({ page, total, jump, finish }: { page: number; total: number; jump(page: number): void; finish(): void }) {
  const t = useMessages(), issue = useId();
  const { formatLocale } = useDeviceFormats();
  const count = formatMeasurement(total, formatLocale);
  const range = formatReadingRange(total, formatLocale);
  const [invalid, setInvalid] = useState(false);
  const firstEdit = useRef(false);
  function selectInitialPage(field: HTMLInputElement) {
    if (firstEdit.current) field.select();
    firstEdit.current = false;
  }
  return <label className="reader-page" dir="ltr">
    <input key={page} aria-label={t('library:readerPage', { total: count })} type="number" inputMode="numeric"
      min="1" max={total} defaultValue={page + 1} enterKeyHint="go"
      aria-invalid={invalid || undefined} aria-describedby={invalid ? issue : undefined}
      onPointerDown={() => { firstEdit.current = false; }}
      onFocus={event => { firstEdit.current = true; event.currentTarget.select(); }}
      onClick={event => {
        // WebKit can collapse the focus selection after click. Keep later clicks available for editing.
        const field = event.currentTarget;
        if (firstEdit.current) window.setTimeout(() => {
          if (document.activeElement === field && firstEdit.current) field.select();
        }, 0);
      }}
      onInput={() => { firstEdit.current = false; setInvalid(false); }}
      onPaste={event => selectInitialPage(event.currentTarget)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') {
          if (!event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) selectInitialPage(event.currentTarget);
          return;
        }
        event.preventDefault(); event.stopPropagation();
        const field = event.currentTarget;
        if (event.key === 'Escape') field.value = String(page + 1);
        else if (!readingTarget(field.value, total)) {
          setInvalid(true);
          firstEdit.current = true;
          field.select();
          return;
        }
        finish();
      }}
      onBlur={event => {
        setInvalid(false);
        const target = readingTarget(event.currentTarget.value, total);
        if (target && target.value !== page) jump(target.value);
        else event.currentTarget.value = String(page + 1);
      }} />
    <span className="reader-count" data-width={range}>
      {invalid ? <InlineError id={issue}>
        <span className="sr-only">{t('reader:invalidPage')} </span>
        <bdi dir="ltr">{range}</bdi>
      </InlineError> : <span aria-hidden="true">/ {count}</span>}
    </span>
  </label>;
}

type EpubReader = Awaited<ReturnType<typeof import('./epub-reader').openEpub>>;
type Reader = { mode: 'epub'; book: EpubReader } | { mode: 'pdf'; book: PdfReader } | { mode: 'comic'; book: ComicReader };
interface PasswordPrompt { wrong: boolean; resolve(value: string): void; reject(reason: Error): void }

export default function BookReader({ book, source, release, back }: {
  book: ReaderBook & { slotId: string; readingId: string; signal?: AbortSignal };
  source: Pick<ReturnType<typeof openLibrarySource>, 'readPreference' | 'writePreference' | 'reportBookProgress' | 'setReadingDirection'>;
  release: RefObject<(() => Promise<boolean>) | null>;
  back(): void;
}) {
  const t = useMessages(), surface = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const promptRef = useRef<PasswordPrompt | undefined>(undefined);
  const [prompt, setPrompt] = useState<PasswordPrompt>();
  const [reader, setReader] = useState<Reader>();
  const [error, setError] = useState<'library:readerError' | 'reader:limit'>();
  const [openAttempt, retryOpen] = useState(0), [pageAttempt, retryPage] = useState(0);
  const settledPage = useRef<{ page: number; attempt: number } | undefined>(undefined);
  const recovery = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(true), [contents, setContents] = useState(false);
  const [settings, setSettings] = useState(false);
  const preferences = useRef<HTMLButtonElement>(null), outline = useRef<HTMLButtonElement>(null);
  const [phase, setPhase] = useState<ReadingPhase>({ stage: 'loading' });
  const progress = useReaderProgress(book, value => source.reportBookProgress(book.id, value, book.slotId, book.readingId));
  const { accept, exiting, feedback } = progress;
  const retrySave = useRef<HTMLButtonElement>(null);
  const [override, setOverride] = useState(book.directionOverride);
  const [directionError, setDirectionError] = useState(false);
  const [page, setPage] = useState(book.format === 'epub' ? 0 : book.position ?? 0);
  const [fraction, setFraction] = useState(book.format === 'epub' ? book.position ?? 0 : 0);
  const [width, setWidth] = useState(0), [zoom, setZoom] = useState(100);
  const tap = useRef<(x: number, wasInactive: boolean) => void>(() => {});
  const pointer = useRef<{ x: number; y: number; inactive: boolean } | undefined>(undefined);
  const mounted = useRef(false);
  const acceptedPage = useRef<number | undefined>(undefined), keyboard = useRef<(event: KeyboardEvent) => void>(() => {});
  const closeReader = useRef<(() => Promise<void>) | undefined>(undefined);

  const paperPreference = usePreference(source, 'reader_theme', 'light');
  const { cjk, formatLocale } = useDeviceFormats();
  const pageMode = usePreference(source, 'reader_spread', 'auto');
  const ready = paperPreference.loaded && pageMode.loaded;
  const theme = paperPreference.loaded ? paperPreference.value : 'dark';
  const [height, setHeight] = useState(0);
  const [viewport, setViewport] = useState(() => [innerWidth, innerHeight] as const);
  const { stage, expanded, explicit, inactive, toggle, wake, hide } = useReaderDisplay(
    reader && !prompt && !error && !progress.confirm && !contents && !settings ? book.id : null, surface);
  useWindowAppearance(expanded ? theme : undefined, inactive);
  const total = reader?.mode === 'epub' ? undefined : reader?.book.count;
  const paired = spreadsEnabled(pageMode.value, viewport[0], viewport[1], width);
  const direction = override ?? book.readingDirection ?? (reader?.mode === 'epub' && reader.book.direction || 'ltr');
  const spread = pageSpread(page, total ?? 0, paired);
  const { paper, ink } = readingColors(theme);
  useEffect(() => {
    const resize = () => setViewport([innerWidth, innerHeight]);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (reader?.mode === 'epub') reader.book.appearance(theme, inactive, cjk);
  }, [reader, theme, inactive, cjk]);

  useEffect(() => {
    if (reader?.mode !== 'epub') return;
    const { renderer } = reader.book.view;
    const columns = paired ? '2' : '1';
    const columnWidth = paired ? Math.max(240, Math.floor(width / 2)) + 'px' : '720px';
    if (renderer.getAttribute('max-column-count') !== columns) renderer.setAttribute('max-column-count', columns);
    if (renderer.getAttribute('max-inline-size') !== columnWidth) renderer.setAttribute('max-inline-size', columnWidth);
  }, [reader, paired, width]);

  async function close(discard = false) {
    if (!await progress.exit(discard)) return false;
    await closeReader.current?.().catch(() => undefined);
    return true;
  }
  async function exit(discard = false) {
    if (await close(discard) && mounted.current) back();
  }
  useLayoutEffect(() => {
    mounted.current = true;
    release.current = async () => {
      if (!await close()) throw Error(localText('reader:saveFirst'));
      return true;
    };
    surface.current?.focus({ preventScroll: true });
    const leaving = () => { if (!progress.leaving.current) void progress.flush(); };
    const hidden = () => { if (document.hidden) leaving(); };
    window.addEventListener('pagehide', leaving);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      mounted.current = false;
      release.current = null;
      window.removeEventListener('pagehide', leaving);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [source, book.readingId, progress.flush, progress.exit]);

  useLayoutEffect(() => {
    if (!book.signal) return;
    const revoke = () => { void closeReader.current?.().catch(() => undefined); back(); };
    if (book.signal.aborted) { revoke(); return; }
    book.signal.addEventListener('abort', revoke);
    return () => book.signal?.removeEventListener('abort', revoke);
  }, [book.signal, back]);

  useEffect(() => {
    // Both paper and spread affect the first layout and its saved position.
    // Do not start a rendition in the fallback style while storage is opening.
    if (!ready) return;
    const controller = new AbortController();
    const signal = book.signal ? AbortSignal.any([controller.signal, book.signal]) : controller.signal;
    const host = surface.current;
    if (!host || signal.aborted) return;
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
      promptRef.current?.reject(new Error(localText('reader:closed')));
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
            accept({ fraction }, initialized);
          }, event => keyboard.current(event), { paper: theme, cjk, wake, tap: (x, hidden) => tap.current(x, hidden) });
          activeReader = { mode: 'epub', book: epub };
        } else if (book.format === 'pdf') {
          const { openPdf } = await import('./pdf-reader');
          const pdf = await openPdf(book, signal, wrong => new Promise((resolve, reject) => {
            if (signal.aborted) { reject(new Error(localText('reader:closed'))); return; }
            const next = { wrong, resolve, reject };
            promptRef.current = next;
            setPrompt(next);
          }));
          activeReader = { mode: 'pdf', book: pdf };
        } else {
          const { openComic } = await import('./comic-reader');
          activeReader = { mode: 'comic', book: await openComic(book, signal, value => { if (!signal.aborted) setPhase(value); }) };
        }
        if (signal.aborted) { await activeReader.book.close(); return; }
        if (activeReader.mode !== 'epub') {
          if (!activeReader.book.count) throw new Error(localText('reader:emptyBook'));
          setPage(Math.max(0, Math.min(Math.floor(book.position ?? 0), activeReader.book.count - 1)));
        }
        setReader(activeReader);
        initialized = true;
        if (activeReader.mode === 'epub') setBusy(false);
      } catch (reason) {
        if (!signal.aborted) {
          setError(reason instanceof Error && reason.message === 'archive-limit' ? 'reader:limit' : 'library:readerError');
          setBusy(false);
        }
      }
    })();
    return () => { void shutdown().catch(() => undefined); };
  }, [book, wake, accept, openAttempt, ready]);

  // Comics scale in CSS. Loading a new blob on resize would re-read the archive
  // even when a keyboard or a sync notice is all that changed.
  const pdf = reader?.mode === 'pdf';
  const available = pdf ? Math.max(160, Math.floor(width * zoom / (spread.pages.length * 100))) : 0;
  const limit = pdf && (paired || expanded) ? Math.max(1, Math.floor(height * zoom / 100)) : Infinity;
  const measured = width > 0 && height > 0;
  useEffect(() => {
    const host = surface.current;
    if (!reader || reader.mode === 'epub' || !host || !measured) return;
    // Keep an already rendered page behind a failed outline. A resize or theme
    // change alone should not restart a broken range transfer.
    const last = settledPage.current;
    if (last?.page === page && last.attempt === pageAttempt && (error || reader.mode === 'pdf' && reader.book.closed)) return;
    // Resizing mid-retry cancels this render. The replacement must still join
    // the in-flight reopen and publish its result at the new size.
    settledPage.current = undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    setBusy(true);
    setPhase({ stage: 'rendering' });
    void (async () => {
      try {
        const pages = document.createDocumentFragment();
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
            image.alt = t('library:readerPageImage', { page: formatMeasurement(index + 1, formatLocale) });
            await image.decode();
            leaf.append(image);
          }
          signal.throwIfAborted();
          pages.append(leaf);
        }
        host.replaceChildren(pages);
        setError(undefined);
        host.scrollTo(0, 0);
        const previous = acceptedPage.current;
        acceptedPage.current = page;
        accept({ page }, previous !== undefined && previous !== page);
      } catch {
        if (!signal.aborted) setError('library:readerError');
      } finally {
        if (!signal.aborted) {
          settledPage.current = { page, attempt: pageAttempt };
          setBusy(false);
        }
      }
    })();
    return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url); };
  }, [reader, page, measured, available, limit, paired, theme, t, formatLocale, accept, pageAttempt]);

  useEffect(() => { if (progress.failure) wake(); }, [progress.failure, wake]);

  const previous = reader?.mode === 'epub' ? !reader.book.view.renderer.atStart : spread.previous !== undefined;
  const next = reader?.mode === 'epub' ? !reader.book.view.renderer.atEnd : spread.next !== undefined;
  function showSection(action: Promise<unknown>) {
    setBusy(true);
    setPhase({ stage: 'rendering' });
    void action.then(() => setError(undefined), () => setError('library:readerError')).finally(() => setBusy(false));
  }
  function navigate(forward: boolean, pan = false) {
    if (!reader || busy || exiting || contents || settings || prompt || progress.confirm) return;
    if (reader.mode === 'pdf' && pan && zoom > 100 && surface.current) {
      // The physical arrow follows the visible canvas to its edge before turning.
      const host = surface.current, before = host.scrollLeft;
      const sign = forward === (direction === 'ltr') ? 1 : -1;
      host.scrollLeft += sign * host.clientWidth * .75;
      if (Math.abs(host.scrollLeft - before) > .5) return;
      const vertical = host.scrollTop;
      host.scrollTop += (forward ? 1 : -1) * host.clientHeight * .75;
      if (Math.abs(host.scrollTop - vertical) > .5) return;
    }
    if (!(forward ? next : previous)) return;
    if (reader.mode === 'epub') showSection(forward ? reader.book.view.next() : reader.book.view.prev());
    else setPage((forward ? spread.next : spread.previous)!);
  }
  // The shared overlay wakes on click before React handles the tap. Use the
  // visibility at pointer-down so the first center tap can reveal the toolbar.
  tap.current = (x, wasInactive) => {
    const rect = surface.current?.getBoundingClientRect();
    if (!rect || !rect.width) return;
    const action = pageTap((x - rect.left) / rect.width, direction);
    if (action === undefined) {
      if (expanded && !wasInactive) hide();
      else wake();
    } else {
      if (expanded && wasInactive) hide();
      navigate(action, true);
    }
  };
  keyboard.current = event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        prompt || contents || settings || progress.confirm) return;
    if (event.key === 'Escape' && event.view && event.view !== window) {
      event.preventDefault();
      if (!event.repeat) backStack.consume('keyboard');
      return;
    }
    const control = (event.target as Element | null)?.closest?.('input,button,[role=option],a,textarea,select,dialog');
    // Closing a menu restores focus to its toolbar button. Paging should still work there.
    const progressBar = control?.matches('.reader-fraction input') && stage.current?.contains(control);
    if (control && !progressBar && !(control.matches('button') && stage.current?.contains(control))) return;
    if (progressBar && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      navigate(event.key === 'ArrowUp');
      return;
    }
    if (event.key.toLowerCase() === 'f' && !event.repeat) { event.preventDefault(); toggle(); return; }
    if (event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'PageUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      navigate(pageTurn(direction, event.key), event.key.startsWith('Arrow'));
    }
  };
  function setDirection(value: ReadingDirection | 'auto') {
    const next = value === 'auto' ? undefined : value;
    setOverride(next);
    setDirectionError(false);
    void source.setReadingDirection(book.id, next, book.slotId, book.readingId).catch(() => setDirectionError(true));
  }
  useBackAction('stage', () => !exiting ? exit() : undefined);
  useBackAction('immersive', explicit ? toggle : undefined);
  const closeLabel = t(book.bytes ? 'reader:back' : 'library:backToBooks');
  const retryable = error !== 'reader:limit' && (reader ? reader.mode !== 'epub' : !book.bytes);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (error && !busy && (active === document.body || active === surface.current || active?.closest('.reader-paging'))) {
      recovery.current?.focus({ preventScroll: true });
    }
  }, [error, busy, expanded]);
  useLayoutEffect(() => {
    if (pageAttempt || openAttempt) surface.current?.focus({ preventScroll: true });
  }, [pageAttempt, openAttempt]);
  function retry() {
    setError(undefined);
    setBusy(true);
    if (reader) retryPage(value => value + 1);
    else retryOpen(value => value + 1);
  }
  const fullscreenLabel = t(expanded ? 'reader:exitFullscreen' : 'reader:fullscreen');
  const finishLabel = t(progress.finished ? 'library:readerFinished' : 'library:readerMarkFinished');
  function pageButton(forward: boolean) {
    const available = forward ? next : previous;
    return <IconButton icon={forward ? 'chevron-right' : 'chevron-left'}
      label={t(forward ? 'library:nextPage' : 'library:previousPage')}
      aria-disabled={busy || exiting || !available} tabIndex={available ? undefined : -1}
      onClick={event => {
        // WebKit leaves focus on the document after a click. Keep paging shortcuts
        // active while rendering and when the user reaches the first or last page.
        event.currentTarget.focus({ preventScroll: true });
        navigate(forward);
      }} />;
  }
  const location = reader?.mode === 'epub' ? reader.book.view.lastLocation : undefined;
  return <article ref={stage} className={'book-reader' + (expanded ? ' expanded' : '') + (inactive ? ' inactive' : '')}
    data-paper={ready ? theme : undefined} data-theme={expanded ? theme : 'dark'} style={{ '--paper': paper, '--paper-ink': ink } as CSSProperties}
    aria-busy={busy} onPointerDownCapture={event => { event.currentTarget.dataset.input = 'pointer'; }}
    onKeyDownCapture={event => { event.currentTarget.dataset.input = event.key === 'Tab' ? 'tab' : 'keyboard'; }}
    onKeyDown={event => keyboard.current(event.nativeEvent)}>
    <LibraryHeading title={book.title} heading={heading} action={{ label: closeLabel, disabled: exiting, run: () => void exit() }}
      titleControl={reader && <IconButton ref={outline} className="reader-outline" icon="down" size={16}
        label={t('library:readerContents')} caption={book.title} aria-haspopup="dialog" aria-expanded={contents}
        disabled={exiting} onClick={() => setContents(true)} />}>
      {reader && <IconButton ref={preferences} icon="settings" label={t('reader:settings')}
        aria-haspopup="dialog" aria-expanded={settings} disabled={exiting} onClick={() => setSettings(true)} />}
      {reader && <IconButton icon="check" label={finishLabel} caption={finishLabel}
        disabled={busy || progress.finished || exiting} onClick={progress.finish} />}
      <IconButton icon={expanded ? 'shrink' : 'expand'} label={fullscreenLabel}
        aria-keyshortcuts="F" aria-pressed={expanded} onClick={toggle} />
    </LibraryHeading>
    <div className={'reader-surface reader-' + (reader?.mode ?? book.format) + (paired ? ' paired' : '')} ref={surface}
      dir={direction} tabIndex={0} aria-label={t('library:readerContent')}
      onPointerDown={e => { pointer.current = e.isPrimary && !e.button ? { x: e.clientX, y: e.clientY, inactive } : undefined; }}
      onPointerCancel={() => { pointer.current = undefined; }}
      onClick={event => {
        const down = pointer.current;
        pointer.current = undefined;
        if (down && !event.defaultPrevented && window.getSelection()?.isCollapsed &&
            Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 8) tap.current(event.clientX, down.inactive);
      }} />
    {reader && <div className="reader-controls">
      <div className="reader-paging" dir={direction}>
        {pageButton(false)}
        {total !== undefined ? <PageNumber page={page} total={total} jump={setPage}
          finish={() => surface.current?.focus({ preventScroll: true })} /> :
          <ReadingProgress fraction={!next ? 1 : !previous ? 0 : Math.min(.99, fraction)}
            jump={target => { if (reader.mode === 'epub') showSection(reader.book.view.goToFraction(target)); }} />}
        {pageButton(true)}
      </div>
      {progress.failure && !progress.confirm && <RetryNotice ref={retrySave} className="reader-save"
        message={t(feedback.message)} actionLabel={t(feedback.retry)} pending={progress.saving || exiting}
        retry={async () => {
          const button = retrySave.current;
          if (await progress.flush() && (document.activeElement === button || document.activeElement === document.body))
            surface.current?.focus({ preventScroll: true });
        }} />}
    </div>}
    {settings && reader && <AnchoredPopover title={t('reader:settings')} trigger={preferences} align="end"
      width={376} maxHeight={530} className="reader-settings" centerCompact="short" onClose={() => setSettings(false)}>
      {reader.mode !== 'comic' && <fieldset>
        <legend>{t('reader:paper')}</legend>
        <SegmentedControl<ReadingTheme> value={theme} onChange={paperPreference.update}
          choices={(['light', 'sepia', 'dark'] as const).map(value => ({
            value, label: t(value === 'light' ? 'reader:white' : `reader:${value}`),
            icon: <i aria-hidden="true" style={{ background: readingColors(value).paper }} />,
          }))} />
      </fieldset>}
      {(reader.mode === 'epub' || (total ?? 0) > 1) && <fieldset>
        <legend>{t('reader:layout')}
          <small role="status">{pageMode.value === 'paired' && !paired && t('reader:pairedHint')}</small>
        </legend>
        <SegmentedControl<ReadingLayout> value={pageMode.value} onChange={pageMode.update}
          choices={[{ value: 'auto', label: t('common:automatic') }, { value: 'single', label: t('reader:single') },
            { value: 'paired', label: t('reader:paired') }]} />
      </fieldset>}
      <fieldset>
        <legend>{t('reader:direction')}</legend>
        <SegmentedControl<ReadingDirection | 'auto'> value={override ?? 'auto'} onChange={setDirection}
          choices={[{ value: 'auto', label: t('reader:publication') }, { value: 'ltr', label: t('reader:ltr') },
            { value: 'rtl', label: t('reader:rtl') }]} />
      </fieldset>
      {reader.mode === 'pdf' && <label>{t('reader:zoom', { percent: formatMeasurement(zoom, formatLocale) })}
        <input aria-label={t('library:readerZoom')} type="range" min="50" max="200" step="10" value={zoom} style={rangeFillStyle(zoom, 50, 200)}
          onChange={event => setZoom(Number(event.currentTarget.value))} /></label>}
      {(paperPreference.failed || pageMode.failed || directionError) && <p role="alert">{t('common:preferenceError')}</p>}
    </AnchoredPopover>}
    {busy && !prompt && <div className="catalog-pending reader-progress" role="status">{t(`reader:${phase.stage}`)}
      {phase.total && phase.done !== undefined && phase.total >= phase.done &&
        <progress value={phase.done} max={phase.total} aria-label={t('reader:progress', { percent: formatMeasurement(100 * phase.done / phase.total, formatLocale, 0) })} />}</div>}
    {error && !busy && <div className="reader-failure">
      <EmptyState role="alert" icon="book-open" title={t(error)} hint={book.title}>
        <button ref={recovery} type="button" className="secondary" disabled={exiting}
          onClick={retryable ? retry : () => void exit()}>{t(retryable ? 'common:retry' : 'common:close')}</button>
      </EmptyState>
    </div>}
    {prompt && <InputPrompt title={t('reader:password')} alert className="reader-password" onCancel={() => void exit()}
      action={t('library:readerUnlock')} onSubmit={field => {
        prompt.resolve(field.value); field.value = ''; promptRef.current = undefined; setPrompt(undefined);
      }}>
      <CredentialField kind="password" name="password" label={t('library:readerPassword')} autoComplete="off" autoFocus required
        issue={prompt.wrong ? t('library:readerWrongPassword') : undefined}
        onChange={() => { if (prompt.wrong) setPrompt({ ...prompt, wrong: false }); }} />
    </InputPrompt>}
    {progress.confirm && <Confirmation title={t(feedback.title)} busy={exiting} cancelLabel={t('reader:stay')}
      onCancel={() => { progress.stay(); requestAnimationFrame(() => surface.current?.focus({ preventScroll: true })); }}
      alternative={{ label: t(feedback.leave), danger: feedback.danger, run: () => void exit(true) }}
      action={{ label: t(feedback.retry), run: () => void exit() }}>
      <p role={feedback.danger ? 'alert' : 'status'}>{t(feedback.message)}</p>
    </Confirmation>}
    {contents && reader && <Contents trigger={outline} close={() => setContents(false)}
      chapters={reader.mode === 'pdf' ? undefined : reader.book.toc}
      pdf={reader.mode === 'pdf' ? reader.book : undefined} page={reader.mode === 'epub' ? undefined : page}
      chapter={location?.tocItem?.href ?? location?.section?.current}
      choose={target => {
        requestAnimationFrame(() => surface.current?.focus({ preventScroll: true }));
        if (reader.mode === 'epub') showSection(reader.book.view.goTo(target));
        else if (typeof target === 'number') setPage(target);
      }} />}
  </article>;
}
