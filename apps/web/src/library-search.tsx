import { useMessages } from '@mediamanager/i18n/react';
import { useImperativeHandle, useRef, type ComponentProps } from 'react';
import { Icon } from './icon';

/** Leave submission, composition and live results with the owning view. */
export function LibrarySearchFields({ label, submitDisabled, ref, value, onChange, ...input }: Omit<ComponentProps<'input'>, 'onChange' | 'value'> & {
  label?: string; submitDisabled?: boolean; value: string; onChange(value: string): void;
}) {
  const t = useMessages(), search = t('library:search');
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!, []);
  function clear() {
    onChange('');
    field.current?.focus({ preventScroll: true });
  }
  return <>
    <input {...input} ref={field} type="search" enterKeyHint="search" aria-label={label ?? search}
      placeholder={input.placeholder ?? label ?? search} value={value} onChange={event => onChange(event.currentTarget.value)}
      onKeyDown={event => {
        input.onKeyDown?.(event);
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.shiftKey) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault(); event.currentTarget.select();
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
