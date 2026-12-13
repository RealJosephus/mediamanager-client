import { visibleHeight } from './window-appearance';
import { breakpoints } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Icon } from './icon';
import { useModal, usePullDown } from './modal';

type Value = string | number;
interface MenuProps<T extends Value> {
  label: string;
  hideLabel?: boolean;
  choices: readonly { value: T; label: string; disabled?: boolean }[];
  disabled?: boolean;
}
type Selection<T extends Value> =
  | { multiple?: false; value: T | undefined; onChange(value: T): void }
  | { multiple: true; value: readonly T[]; onChange(values: T[]): void };

export function ChoiceMenu<T extends Value>(props: MenuProps<T> & { value: T | undefined; onChange(next: T): void }) {
  return <Menu<T> {...props} multiple={false} />;
}

export function MultiChoiceMenu<T extends Value>(props: MenuProps<T> & { value: readonly T[]; onChange(next: T[]): void }) {
  return <Menu<T> {...props} multiple />;
}

type Opening = { touch: boolean; fromEnd: boolean };

function Menu<T extends Value>(props: MenuProps<T> & Selection<T>) {
  const { label, hideLabel, choices, disabled } = props;
  const t = useMessages(), id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const [opening, setOpening] = useState<Opening>();
  const pointer = useRef('');
  const summary = choices.filter(item => props.multiple ? props.value.includes(item.value) : props.value === item.value)
    .map(item => item.label).join(', ');
  const unavailable = disabled || !choices.some(item => !item.disabled);
  useLayoutEffect(() => { if (unavailable) setOpening(undefined); }, [unavailable]);
  function show(touch: boolean, fromEnd = false) {
    if (!unavailable) setOpening({ touch, fromEnd });
  }
  return <div className="choice-menu">
    <span className={hideLabel ? 'sr-only' : undefined} id={id + '-label'}>{label}</span>
    <button ref={trigger} type="button" className="choice-trigger" aria-haspopup="listbox" aria-expanded={!!opening}
      aria-controls={opening ? id : undefined} aria-labelledby={id + '-label ' + id + '-value'}
      aria-disabled={unavailable || undefined} tabIndex={unavailable ? -1 : 0} disabled={!choices.length}
      onPointerDown={event => { pointer.current = event.pointerType; }}
      onClick={event => show(event.detail > 0 && (pointer.current === 'touch' || pointer.current === 'pen'))}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); show(false, event.key === 'ArrowUp');
        }
      }}>
      <span id={id + '-value'} dir="auto">{summary || t('common:choose')}</span><Icon name="down" size={16} />
    </button>
    {opening && !unavailable && <ChoicePanel id={id} source={props} trigger={trigger} opening={opening}
      dismiss={() => setOpening(undefined)} />}
  </div>;
}

function usePanelPlacement(dialog: RefObject<HTMLDialogElement | null>, trigger: RefObject<HTMLButtonElement | null>, touch: boolean) {
  useLayoutEffect(() => {
    const node = dialog.current!, button = trigger.current!;
    const win = button.ownerDocument.defaultView!, viewport = win.visualViewport;
    function place() {
      const rect = button.getBoundingClientRect();
      const width = viewport?.width ?? win.innerWidth, height = visibleHeight(win);
      const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
      const above = rect.top - y - 12, below = y + height - rect.bottom - 12;
      const sheet = width < breakpoints.medium || (touch && width < breakpoints.expanded) || Math.max(above, below) < 144;
      node.dataset.sheet = String(sheet);
      node.style.width = sheet ? width + 'px' : 'max-content';
      node.style.maxWidth = (sheet ? width : Math.min(width - 16, Math.max(rect.width, 360))) + 'px';
      node.style.minWidth = sheet ? '0' : Math.min(width - 16, Math.max(rect.width, 192)) + 'px';
      node.style.maxHeight = (sheet ? Math.floor(height * .8) : Math.min(320, Math.max(above, below))) + 'px';
      const left = getComputedStyle(button).direction === 'rtl' ? rect.right - node.offsetWidth : rect.left;
      const flip = !sheet && node.offsetHeight > below && above > below;
      node.dataset.side = sheet ? 'sheet' : flip ? 'above' : 'below';
      node.style.left = (sheet ? x : Math.max(x + 8, Math.min(left, x + width - node.offsetWidth - 8))) + 'px';
      node.style.top = (sheet ? y + height - node.offsetHeight : flip ? rect.top - 4 - node.offsetHeight : rect.bottom + 4) + 'px';
    }
    const observer = new ResizeObserver(place);
    observer.observe(node);
    observer.observe(button);
    const scroll = (e: Event) => { if (!(e.target instanceof Node && node.contains(e.target))) place(); };
    win.addEventListener('resize', place);
    win.addEventListener('scroll', scroll, true);
    win.addEventListener('host-insets-changed', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    place();
    return () => {
      observer.disconnect();
      win.removeEventListener('resize', place);
      win.removeEventListener('scroll', scroll, true);
      win.removeEventListener('host-insets-changed', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
  }, [dialog, trigger, touch]);
}

function ChoicePanel<T extends Value>({ source, id, trigger, opening, dismiss }: {
  source: MenuProps<T> & Selection<T>; id: string; trigger: RefObject<HTMLButtonElement | null>;
  opening: Opening; dismiss(): void;
}) {
  const t = useMessages(), dialog = useRef<HTMLDialogElement>(null), list = useRef<HTMLDivElement>(null);
  const { label, choices } = source;
  const [draft, setDraft] = useState<readonly T[]>(() => source.multiple ? source.value : []);
  const search = useRef({ text: '', time: 0 });
  const drag = usePullDown(dismiss);
  const enabled = choices.filter(item => !item.disabled);
  const selected = (value: T) => source.multiple ? draft.includes(value) : source.value === value;
  const [active, focus] = useState(() => enabled.find(item => selected(item.value))?.value
    ?? (opening.fromEnd ? enabled.at(-1) : enabled[0])!.value);
  const current = enabled.some(item => item.value === active) ? active : enabled[0]!.value;
  useModal(dialog, trigger, true, 'selection');
  usePanelPlacement(dialog, trigger, opening.touch);
  useLayoutEffect(() => {
    const row = list.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);

  function choose(value: T) {
    if (!source.multiple) { dismiss(); source.onChange(value); return; }
    focus(value);
    setDraft(values => values.includes(value) ? values.filter(v => v !== value) : [...values, value]);
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    const index = enabled.findIndex(item => item.value === current);
    let next: number | undefined;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = enabled.length - 1; break;
      case 'ArrowDown': next = (index + 1) % enabled.length; break;
      case 'ArrowUp': next = (index + enabled.length - 1) % enabled.length; break;
      default: {
        if (event.key.length !== 1 || event.key === ' ') return;
        const now = performance.now(), text = event.key.toLocaleLowerCase();
        const prefix = (now - search.current.time < 700 ? search.current.text : '') + text;
        search.current = { text: prefix, time: now };
        for (let step = 0; step < enabled.length; step++) {
          const at = (index + step + (prefix.length === 1 ? 1 : 0)) % enabled.length;
          if (enabled[at]!.label.toLocaleLowerCase().startsWith(prefix)) { next = at; break; }
        }
      }
    }
    event.preventDefault(); event.stopPropagation();
    if (next !== undefined) focus(enabled[next]!.value);
  }

  return <dialog onToggle={event => event.stopPropagation()} ref={dialog} className="choice-panel" aria-modal="true" aria-label={label} {...drag}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); dismiss();
      }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dismiss();
    }}>
    <div className="choice-handle" data-handle="" aria-hidden="true" />
    <div className="choice-heading"><span>{label}</span>
      <button type="button" onClick={dismiss} aria-label={t('common:close')} title={t('common:close')}><Icon name="close" /></button>
    </div>
    <div ref={list} id={id} role="listbox" aria-multiselectable={source.multiple || undefined} data-scroll=""
      aria-label={label} className="choice-list" onKeyDown={move}
      onScroll={event => { event.currentTarget.dataset.scrolled = String(event.currentTarget.scrollTop > 0); }}>
      {choices.map(item => <button key={item.value} type="button" role="option" tabIndex={current === item.value ? 0 : -1}
        aria-selected={selected(item.value)} disabled={item.disabled} aria-disabled={item.disabled || undefined}
        onClick={() => choose(item.value)}>
        <span dir="auto">{item.label}</span>{selected(item.value) && <Icon name="check" />}
      </button>)}
    </div>
    {source.multiple && <footer>
      <button type="button" onClick={dismiss}>{t('common:cancel')}</button>
      <button type="button" className="primary" onClick={() => {
        dismiss();
        source.onChange(draft.filter(value => choices.some(item => item.value === value)));
      }}>{t('common:apply')}</button>
    </footer>}
  </dialog>;
}

export function SettingSwitch({ label, checked, disabled, onChange, description }: {
  label: string; description?: string; checked: boolean; disabled?: boolean; onChange(value: boolean): void;
}) {
  const id = useId();
  return <button type="button" className="setting-switch" role="switch" aria-checked={checked} aria-labelledby={id}
    aria-describedby={description ? id + '-description' : undefined} disabled={disabled} aria-disabled={disabled || undefined}
    onClick={() => { if (!disabled) onChange(!checked); }}>
    <span><span id={id}>{label}</span>{description && <small id={id + '-description'}>{description}</small>}</span>
    <span className="switch-track" aria-hidden="true" />
  </button>;
}
