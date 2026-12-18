import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useImperativeHandle, useRef, type ComponentProps, type RefObject } from 'react';
import { EmptyState } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { Icon } from './icon';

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

function clearQuery(input: HTMLInputElement | null, change: (value: string) => void, reset: () => void) {
  change('');
  reset();
  input?.focus({ preventScroll: true });
  input?.scrollIntoView({ block: 'nearest' });
}

export function BrowseSearch({ label, draft, change, query, search, busy = false, loading = busy, failed, field, results, shortcut, empty }: {
  label?: string; draft: string; change(value: string): void; query: string; search(text: string): void;
  busy?: boolean; loading?: boolean; failed?: boolean; empty?: string;
  field?: RefObject<HTMLInputElement | null>; results?: RefObject<HTMLElement | null>; shortcut?: boolean;
}) {
  const t = useMessages(), local = useRef<HTMLInputElement>(null);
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
        resetResults={reset} />
    </form>
    {empty && query && !loading && !failed && <EmptyState icon="search" title={empty}>
      <button type="button" className="secondary" disabled={busy}
        onClick={() => clearQuery(input.current, change, reset)}>{t('catalog:clearSearch')}</button>
    </EmptyState>}
  </>;
}

/** Submit-only lists may still be fetching the previous query when the user clears it. */
export function LibrarySearchFields({ label, shortcut, submitDisabled, ref, value, onChange, resetResults, ...input }: Omit<ComponentProps<'input'>, 'onChange' | 'value'> & {
  shortcut?: boolean;
  label?: string; submitDisabled?: boolean; value: string; onChange(value: string): void;
  resetResults?(): void;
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
    if (!submitDisabled) resetResults?.();
  }
  function clear() {
    clearQuery(field.current, onChange, reset);
  }
  return <>
    <input {...input} ref={field} type="search" enterKeyHint="search" aria-label={label ?? search}
      placeholder={input.placeholder ?? label ?? search} value={value}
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
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.shiftKey) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault(); selectLibraryQuery(event.currentTarget);
        } else if (value && !event.ctrlKey && !event.metaKey && event.key === 'Escape') {
          event.preventDefault(); clear();
        }
      }} />
    {value && <button className="search-clear" type="button" aria-label={t('catalog:clear')} title={t('catalog:clear')}
      onMouseDown={event => event.preventDefault()} onClick={clear}><Icon name="close" size={18} /></button>}
    <button className="search-submit" type="submit" disabled={submitDisabled} aria-label={search} title={search}>
      <Icon name="search" size={18} />
    </button>
  </>;
}
