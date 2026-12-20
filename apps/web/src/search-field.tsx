import { useMessages } from '@mediamanager/i18n/react';
import { useImperativeHandle, useLayoutEffect, useRef, type ComponentProps, type RefObject } from 'react';
import { Icon } from './icon';

/** Search fields also appear in narrow sheets on otherwise wide screens. */
export function useSearchPlaceholder(field: RefObject<HTMLInputElement | null>, placeholder: string, compact?: string) {
  const t = useMessages(), short = t('library:search');
  useLayoutEffect(() => {
    const node = field.current!;
    if (placeholder === short && !compact) return;
    const metrics = document.createElement('canvas').getContext('2d');
    if (!metrics) return;
    const fit = () => {
      if (!node.clientWidth) return;
      const style = getComputedStyle(node);
      metrics.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      const width = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const fits = (value: string) => metrics.measureText(value).width + 4 <= width;
      const text = fits(placeholder) ? placeholder : compact && !fits(short) ? compact : short;
      if (node.placeholder !== text) node.placeholder = text;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    document.fonts.addEventListener('loadingdone', fit);
    fit();
    return () => { observer.disconnect(); document.fonts.removeEventListener('loadingdone', fit); };
  }, [field, placeholder, short, compact]);
}

export function SearchClear({ clear, disabled }: { clear(): void; disabled?: boolean }) {
  const label = useMessages()('catalog:clear');
  return <button className="search-clear" type="button" disabled={disabled} aria-label={label} title={label}
    onMouseDown={event => event.preventDefault()} onClick={clear}><Icon name="close" size={18} /></button>;
}

export function SearchField({ ref, label, clear, clearOnEscape = true, placeholder = label, onKeyDown, ...input }: ComponentProps<'input'> & {
  label: string; clear(): void; clearOnEscape?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => field.current!, []);
  useSearchPlaceholder(field, placeholder);
  return <>
    <input ref={field} enterKeyHint="search" aria-label={label} placeholder={placeholder} {...input}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (clearOnEscape && event.key === 'Escape' && event.currentTarget.value && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          event.preventDefault(); event.stopPropagation(); clear();
        } else onKeyDown?.(event);
      }} />
    {input.value !== '' && <SearchClear clear={clear} disabled={input.disabled} />}
  </>;
}
