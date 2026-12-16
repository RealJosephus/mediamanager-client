import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useImperativeHandle, useRef, type ComponentProps } from 'react';
import { Icon } from './icon';

export function selectLibraryQuery(input: HTMLInputElement | null | undefined) {
  if (!input) return;
  input.focus({ preventScroll: true });
  input.select();
  input.scrollIntoView({ block: 'nearest' });
}

/** Submit-only lists may still be fetching the previous query when the user clears it. */
export function LibrarySearchFields({ label, submitDisabled, ref, value, onChange, resetResults, ...input }: Omit<ComponentProps<'input'>, 'onChange' | 'value'> & {
  label?: string; submitDisabled?: boolean; value: string; onChange(value: string): void;
  resetResults?(): void;
}) {
  const t = useMessages(), search = t('library:search');
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!, []);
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
    onChange('');
    reset();
    field.current?.focus({ preventScroll: true });
    field.current?.scrollIntoView({ block: 'nearest' });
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
