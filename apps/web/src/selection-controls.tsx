import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './transport';

export function ChoiceMenu<T extends string | number>({ label, hideLabel, choices, value, selectedValues, disabled, onChange }: {
  label: string;
  hideLabel?: boolean;
  choices: readonly { value: T; label: string; disabled?: boolean }[];
  value: T | undefined;
  selectedValues?: readonly T[];
  disabled?: boolean;
  onChange(next: T): void;
}) {
  const t = useMessages();
  const id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null), start = useRef(0), search = useRef({ text: '', time: 0 });
  const [open, setOpen] = useState(false);
  const isSelected = (item: T) => selectedValues ? selectedValues.includes(item) : item === value;
  const selected = choices.findIndex(item => isSelected(item.value));
  const summary = selectedValues ? choices.filter(item => isSelected(item.value)).map(item => item.label).join(', ') : choices[selected]?.label;
  function show(fallback: number) {
    if (disabled) return;
    start.current = selected >= 0 ? selected : fallback;
    search.current.text = '';
    setOpen(true);
  }
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useLayoutEffect(() => {
    const options = list.current;
    if (!open || !options) return;
    options.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    options.querySelectorAll<HTMLButtonElement>('[role="option"]')[start.current]?.focus();
  }, [open]);
  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);
  useEffect(() => {
    if (!open || !root.current) return;
    const doc = root.current.ownerDocument;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    doc.addEventListener('pointerdown', outside, true);
    return () => doc.removeEventListener('pointerdown', outside, true);
  }, [open]);
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    if (!rows.length) return;
    const index = rows.indexOf(event.target as HTMLButtonElement);
    let next;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = rows.length - 1; break;
      case 'ArrowDown': next = (index + 1) % rows.length; break;
      case 'ArrowUp': next = (index + rows.length - 1) % rows.length; break;
      default: {
        if (event.key.length !== 1 || event.key === ' ' || event.ctrlKey || event.altKey || event.metaKey) return;
        const now = performance.now(), text = event.key.toLocaleLowerCase();
        search.current.text = (now - search.current.time < 700 ? search.current.text : '') + text;
        search.current.time = now;
        const prefix = search.current.text;
        for (let step = 1; step <= rows.length; step++) {
          const at = (index + step) % rows.length;
          if (choices[at]?.label.toLocaleLowerCase().startsWith(prefix)) { next = at; break; }
        }
      }
    }
    if (next !== undefined) { event.preventDefault(); rows[next]?.focus(); }
  }
  return <div ref={root} className="choice-menu" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <span className={hideLabel ? 'sr-only' : undefined} id={id + '-label'}>{label}</span>
    <button ref={trigger} type="button" className="choice-trigger" aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-labelledby={id + '-label ' + id + '-value'}
      aria-disabled={disabled || undefined} disabled={!choices.length}
      onClick={() => open ? close() : show(0)} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); show(event.key === 'ArrowUp' ? choices.length - 1 : 0);
        }
      }}>
      <span id={id + '-value'}>{summary || t('common:choose')}</span><Icon name="down" />
    </button>
    {open && !disabled && <div ref={list} id={id} role="listbox" aria-multiselectable={selectedValues ? true : undefined}
      aria-labelledby={id + '-label'} className="choice-list" onKeyDown={move}>
      {choices.map(item => <button key={item.value} type="button" role="option" tabIndex={-1}
        aria-selected={isSelected(item.value)} aria-disabled={item.disabled || undefined}
        onClick={() => { if (disabled || item.disabled) return; if (!selectedValues) close(); onChange(item.value); }}>
        <span>{item.label}</span>{isSelected(item.value) && <Icon name="check" />}
      </button>)}
    </div>}
  </div>;
}

export function SettingSwitch({ label, checked, disabled, onChange }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(value: boolean): void;
}) {
  return <button type="button" className="setting-switch" role="switch" aria-checked={checked}
    disabled={disabled} aria-disabled={disabled || undefined}
    onClick={() => { if (!disabled) onChange(!checked); }}>
    <span>{label}</span><span className="switch-track" aria-hidden="true" />
  </button>;
}
