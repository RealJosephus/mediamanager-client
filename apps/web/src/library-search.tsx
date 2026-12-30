import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type ComponentProps, type RefObject } from 'react';
import { EmptyState } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { Icon } from './icon';
import { SearchField } from './search-field';

export function selectLibraryQuery(input: HTMLInputElement | null | undefined) {
  if (!input) return;
  input.focus({ preventScroll: true });
  input.select();
  input.scrollIntoView({ block: 'nearest' });
}

type FirstResult = (input: HTMLInputElement) => HTMLElement | null | undefined;

/** Skip row headings, sorting and pagination controls when entering a result set. */
const firstBrowseCard: FirstResult = input => input.form?.parentElement?.querySelector<HTMLButtonElement>('.card-link:enabled');
const firstListButton = (list: RefObject<HTMLElement | null>) => list.current?.querySelector<HTMLButtonElement>('button:enabled');

/** Restore the exact viewport first. Reveal the selection only if the layout changed. */
export function restoreBrowsePosition(pane: HTMLElement, selector: string, origin?: { index: number; scrollTop?: number }) {
  const item = origin ? pane.querySelectorAll<HTMLButtonElement>(selector)[origin.index] :
    pane.querySelector<HTMLButtonElement>(selector + '[aria-current]');
  if (!item) return false;
  if (origin?.scrollTop !== undefined) pane.scrollTop = origin.scrollTop;
  focusAndReveal(item);
  return true;
}

/** Enter the first new item after an explicit request. Don't interrupt later typing or navigation. */
export function usePageAction(grid: RefObject<HTMLElement | null>, loading: boolean, selector: string,
  fallback: RefObject<HTMLElement | null>, scope?: unknown) {
  const action = useRef<HTMLButtonElement>(null);
  const recovery = useRef<HTMLButtonElement>(null);
  const requested = useRef<{ button: HTMLButtonElement; scope?: unknown; previous: Set<HTMLButtonElement> }>(undefined);
  function request(load: () => void, button = action.current) {
    if (!button || loading || requested.current) return;
    button.focus({ preventScroll: true });
    requested.current = { button, scope, previous: new Set(grid.current?.querySelectorAll<HTMLButtonElement>(selector)) };
    load();
  }
  useLayoutEffect(() => {
    const target = requested.current;
    if (!target || loading) return;
    requested.current = undefined;
    if (target.scope !== scope || document.activeElement !== target.button && document.activeElement !== document.body) return;
    // A merged page can insert a newer release ahead of the original results.
    const items = [...grid.current?.querySelectorAll<HTMLButtonElement>(selector) ?? []];
    const retained = target.button.isConnected ? target.button : undefined;
    const next = items.find(item => !target.previous.has(item)) ?? retained ?? recovery.current ?? action.current ?? items.at(-1) ?? fallback.current;
    if (next) focusAndReveal(next);
  });
  return { action, recovery, request };
}

/** Only move focus after an explicit submit, while the user is still in that same query. */
export function useSearchResultFocus(field: RefObject<HTMLInputElement | null>, list: RefObject<HTMLElement | null> | FirstResult, loading: boolean) {
  const submitted = useRef<{ input: HTMLInputElement; value: string }>(undefined);
  function focusFirst() {
    const request = submitted.current;
    submitted.current = undefined;
    if (request && request.input === field.current && request.input === document.activeElement && request.input.value === request.value) {
      const first = typeof list === 'function' ? list(request.input) : firstListButton(list);
      if (first) focusAndReveal(first);
    }
  }
  useEffect(() => { if (!loading) focusFirst(); }, [loading]);
  return (alreadyLoaded: boolean) => {
    const input = field.current;
    submitted.current = input && input === document.activeElement ? { input, value: input.value } : undefined;
    if (alreadyLoaded && !loading) focusFirst();
  };
}

function clearQuery(input: HTMLInputElement | null, change: (value: string) => void, reset?: () => void) {
  change('');
  reset?.();
  input?.focus({ preventScroll: true });
  input?.scrollIntoView({ block: 'nearest' });
}

export function EmptySearch({ title, field, change, reset, busy }: {
  title: string; field: RefObject<HTMLInputElement | null>; change(value: string): void; reset?(): void; busy?: boolean;
}) {
  const t = useMessages();
  return <EmptyState icon="search" title={title}>
    <button type="button" className="secondary" disabled={busy}
      onClick={() => clearQuery(field.current, change, reset)}>{t('catalog:clearSearch')}</button>
  </EmptyState>;
}

export function BrowseSearch({ label, draft, change, query, search, busy = false, loading = busy, failed, field, results, shortcut, empty, cancelPending }: {
  label?: string; draft: string; change(value: string): void; query: string; search(text: string): void;
  busy?: boolean; loading?: boolean; failed?: boolean; empty?: string;
  field?: RefObject<HTMLInputElement | null>; results?: RefObject<HTMLElement | null>; shortcut?: boolean; cancelPending?(): void;
}) {
  const local = useRef<HTMLInputElement>(null);
  const input = field ?? local;
  const reset = () => { if (query) search(''); };
  const focusResult = useSearchResultFocus(input, node => {
    if (failed || query !== node.value.trim()) return null;
    return results ? firstListButton(results) : firstBrowseCard(node);
  }, loading);
  return <>
    <form className="library-search" role="search" onSubmit={event => {
      event.preventDefault();
      const text = draft.trim();
      const current = text === query && !failed;
      if (text || results) focusResult(current);
      if (!current) search(text);
    }}>
      <LibrarySearchFields ref={input} shortcut={shortcut} label={label} submitDisabled={busy} value={draft} onChange={change}
        resetResults={reset} cancelPending={cancelPending} />
    </form>
    {empty && query && !loading && !failed &&
      <EmptySearch title={empty} field={input} change={change} reset={reset} busy={busy} />}
  </>;
}

/** Submit-only lists may still be fetching the previous query when the user clears it. */
export function LibrarySearchFields({ label, shortcut, submitDisabled, ref, value, onChange, resetResults, cancelPending, ...input }: Omit<ComponentProps<'input'>, 'onChange' | 'value'> & {
  shortcut?: boolean;
  label?: string; submitDisabled?: boolean; value: string; onChange(value: string): void;
  resetResults?(): void; cancelPending?(): void;
}) {
  const t = useMessages(), search = t('library:search');
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!, []);
  useEffect(() => {
    if (!shortcut) return;
    function find(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
          ((event.ctrlKey || event.metaKey) ? event.key.toLowerCase() !== 'k' : event.key !== '/')) return;
      const input = field.current;
      if (!input || input.closest('[hidden], [inert]') || !input.getClientRects().length ||
          !(event.target instanceof Element) || event.target.closest('input,textarea,[contenteditable=true]')) return;
      if (document.querySelector('dialog[open]') && !input.closest('dialog[open]')?.contains(event.target)) return;
      event.preventDefault();
      selectLibraryQuery(input);
    }
    window.addEventListener('keydown', find, true);
    return () => window.removeEventListener('keydown', find, true);
  }, [shortcut]);
  const pendingReset = useRef(false);
  useEffect(() => {
    if (!pendingReset.current || submitDisabled) return;
    pendingReset.current = false;
    if (!value) resetResults?.();
  }, [value, submitDisabled, resetResults]);
  function reset() {
    pendingReset.current = !!resetResults && !!submitDisabled;
    // Cancel the read now. Apply the reset on the first enabled render so
    // the previous committed query can still be replaced by an unfiltered page.
    if (submitDisabled) cancelPending?.();
    else resetResults?.();
  }
  function clear() {
    clearQuery(field.current, onChange, reset);
  }
  return <>
    <SearchField {...input} ref={field} type="search" label={label ?? search} value={value} clear={clear}
      onChange={event => {
        const text = event.currentTarget.value;
        pendingReset.current = false;
        onChange(text);
        if (!text && !(event.nativeEvent as InputEvent).isComposing) reset();
      }}
      onCompositionEnd={event => {
        input.onCompositionEnd?.(event);
        if (!event.currentTarget.value) reset();
      }}
      onKeyDown={event => {
        input.onKeyDown?.(event);
        if (event.defaultPrevented || event.altKey || event.shiftKey) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault(); selectLibraryQuery(event.currentTarget);
        }
      }} />
    <button className="search-submit" type="submit" disabled={submitDisabled} aria-label={search} title={search}>
      <Icon name="search" size={18} />
    </button>
  </>;
}
