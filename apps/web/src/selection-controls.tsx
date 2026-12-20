import { compactHeight, dialogHeight, observeViewport, visibleHeight } from './window-appearance';
import { breakpoints, type IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import {
  Fragment, useId, useLayoutEffect, useRef, useState,
  type ComponentProps, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject,
} from 'react';
import { anchorPanel, centerOnResize, centerScrollItem, observeMenuScroll, observePanelSize, observeScrollEdges } from './anchored-panel';
import { focusAndReveal, moveInGrid } from './gamepad-navigation';
import { isStationaryPointer } from './transport-gestures';
import { Icon, PlayerIcon } from './icon';
import { IconButton } from './library-heading';
import { useModal } from './modal';
import { SearchField } from './search-field';

type Value = string | number;

export function SegmentedControl<T extends Value>({ value, choices, onChange }: {
  value: T; choices: readonly { value: T; label: string; icon?: ReactNode }[]; onChange(value: T): void;
}) {
  const name = useId();
  return <div className="mm-segments">
    {choices.map(choice => <label key={choice.value}>
      <input type="radio" name={name} checked={value === choice.value} onChange={() => onChange(choice.value)} />
      <span>{choice.icon}{choice.label}</span>
    </label>)}
  </div>;
}

type StepButton = { label: string; press?: () => void };

export function NumberStepper({ decrease, increase, step, reset, children }: {
  decrease: StepButton; increase: StepButton; step?: number; reset?: StepButton; children: ReactNode;
}) {
  function button(action: StepButton, content: ReactNode) {
    return <button type="button" className="secondary" aria-label={action.label} title={action.label}
      disabled={!action.press} onClick={action.press}>{content}</button>;
  }
  return <div className="number-stepper" data-reset={reset ? true : undefined}>
    {button(decrease, step ? <bdi dir="ltr">−{step}</bdi> : <Icon name="minus" />)}
    {children}
    {button(increase, step ? <bdi dir="ltr">+{step}</bdi> : <Icon name="plus" />)}
    {reset && button(reset, <Icon name="reload" size={17} />)}
  </div>;
}

export function PlaybackDelay({ label, decrease, increase, increment, reset, error, saving, cancel, ...input }: {
  label: string; decrease: StepButton; increase: StepButton; increment: number; reset(): void;
  error?: string; saving?: boolean; cancel?(): void;
} & ComponentProps<'input'>) {
  const t = useMessages(), id = useId();
  return <div className="track-delay" aria-busy={saving}>
    <label htmlFor={id}>{label}</label>
    <NumberStepper step={increment} decrease={decrease} increase={increase}
      reset={{ label: t('player:resetDelay'), press: reset }}>
      <input {...input} id={id} dir="ltr" type="number" aria-describedby={error ? id + '-error' : undefined}
        onKeyDown={event => {
          if (cancel && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
          else input.onKeyDown?.(event);
        }} />
    </NumberStepper>
    {error && <p id={id + '-error'} className="error" role="alert">{error}</p>}
  </div>;
}

/** Open a chapter, season or episode list at the current entry. Keep an active filter focused on reset. */
export function useCenteredCurrentFocus(open: boolean, listRef: RefObject<HTMLElement | null>, depKey: string, filtering = false) {
  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const scroller = list?.closest<HTMLElement>('[data-scroll]');
    const target = list?.querySelector<HTMLButtonElement>('button[aria-current]:enabled')
      ?? list?.querySelector<HTMLButtonElement>('button:enabled');
    if (list && target && scroller) {
      if (!filtering && !list.closest('dialog')?.querySelector('input[type=search]:focus')) target.focus({ preventScroll: true });
      const release = centerOnResize(scroller, () => {
        const active = list.ownerDocument.activeElement;
        if (active && active !== list && list.contains(active)) return active;
        return filtering ? null : target;
      });
      const stop = observeScrollEdges(scroller);
      return () => { release(); stop(); };
    }
  }, [open, listRef, depKey, filtering]);
}

const menuRows = 'button:is(.mm-scope-item,.anchored-popover-item,.mm-settings-tab,.library-drawer button,.panel-chapters button,' +
  '.media-list .member,.space-grid > button,.space-footer .history-undo button,.recent-split button,.recent-restore):enabled, .library-drawer summary';

function menuItems(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLElement>(menuRows)].filter(item => item.getClientRects().length);
}

export type MenuFocus = 'panel' | 'first' | 'last';

export function menuButton(open: (button: HTMLButtonElement, focus: MenuFocus) => void) {
  const activate = (button: HTMLButtonElement, focus: MenuFocus) => {
    button.focus({ preventScroll: true });
    open(button, focus);
  };
  return {
    'aria-haspopup': 'dialog' as const,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      activate(event.currentTarget, event.detail ? 'panel' : 'first');
    },
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing ||
          !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      activate(event.currentTarget, event.key === 'ArrowUp' ? 'last' : 'first');
    },
  };
}

export function useMenuFocus(ref: RefObject<HTMLDialogElement | null>, focus?: MenuFocus) {
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!focus || !menu?.open) return;
    // WebKit can paint the first command as selected after a tap.
    if (focus === 'panel') { menu.focus({ preventScroll: true }); return; }
    const item = menuItems(menu).at(focus === 'first' ? 0 : -1);
    if (item) focusAndReveal(item);
  }, [ref, focus]);
}

// Keep Enter on the row the mouse actually moved to. A stationary pointer
// must not take focus back when the keyboard scrolls a menu underneath it.
export function followMenuPointer(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== 'mouse' || event.buttons || isStationaryPointer(event.nativeEvent)) return;
  const selector = menuRows + ', button:is([role=option],.scope-filter-actions button,.search-filter-options button,.alphabet-grid button):enabled';
  const item = (event.target as Element).closest<HTMLElement>(selector);
  const active = event.currentTarget.ownerDocument.activeElement;
  if (item && active !== item && active?.matches(selector) && event.currentTarget.contains(active)) {
    item.focus({ preventScroll: true });
  }
}

export function moveMenuFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) ||
      !(event.target instanceof HTMLElement) || event.target !== event.currentTarget && !event.target.matches(menuRows)) return;
  const buttons = menuItems(event.currentTarget);
  if (!buttons.length) return;
  const index = buttons.indexOf(event.target);
  if (index < 0 && event.target !== event.currentTarget) return;
  event.preventDefault(); event.stopPropagation();
  const next = event.key === 'Home' ? 0 : event.key === 'End' || index < 0 && event.key === 'ArrowUp' ? buttons.length - 1 :
    (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
  focusAndReveal(buttons[next]!);
}

export interface ChoiceOption<T extends Value> {
  readonly value: T;
  readonly label: string;
  readonly subtitle?: string;
  readonly triggerLabel?: string;
  readonly badge?: string;
  readonly icon?: IconName;
  readonly group?: string;
  readonly dividerBefore?: boolean;
  readonly danger?: boolean;
  readonly disabled?: boolean;
}

interface MenuProps<T extends Value> {
  label: string;
  /** Use a shorter row label when the surrounding group already names the context. */
  shortLabel?: string;
  valueSuffix?: ReactNode;
  description?: string;
  hideLabel?: boolean;
  inlineLabel?: string;
  triggerIcon?: IconName;
  renderIcon?(value: T): ReactNode;
  iconOnly?: boolean;
  placeholder?: string;
  className?: string;
  choices: readonly ChoiceOption<T>[];
  panelHint?: string;
  /** Opt in to filtering and supply aliases in addition to the visible text. */
  searchKeywords?(choice: ChoiceOption<T>): string;
  disabled?: boolean;
}
type MultiSelection<T extends Value> = {
  value: readonly T[];
  onChange(next: T[]): void;
  renderPanel?(panel: {
    trigger: RefObject<HTMLButtonElement | null>; onClose(): void; onApply(next: T[]): void;
  }): ReactNode;
};
type Selection<T extends Value> =
  | { multiple?: false; value: T | undefined; onChange(value: T): void }
  | ({ multiple: true } & MultiSelection<T>);

export function rangeFillStyle(value: number, min = 0, max = 100): CSSProperties {
  const span = max - min;
  const pct = span > 0 && Number.isFinite(value) ? Math.min(100, Math.max(0, ((value - min) / span) * 100)) : 0;
  return { '--range-pct': `${pct.toFixed(2)}%` } as CSSProperties;
}

export function ChoiceMenu<T extends Value>(props: MenuProps<T> & { value: T | undefined; onChange(next: T): void }) {
  return <Menu<T> {...props} multiple={false} />;
}

export function MultiChoiceMenu<T extends Value>(props: MenuProps<T> & MultiSelection<T>) {
  return <Menu<T> {...props} multiple />;
}

/** Keep the player and the page fixed when opening a group or following a list of results. */
export function revealPlayerSection(section: HTMLElement, align: 'auto' | 'start' | 'nearest' = 'auto') {
  const body = section.closest<HTMLElement>('[data-player-drawer=open] > [data-group]');
  if (!body?.clientHeight || !section.getClientRects().length) return;
  const bounds = section.getBoundingClientRect(), viewport = body.getBoundingClientRect();
  if (align !== 'start' && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) return;
  const scale = viewport.height / body.offsetHeight;
  if (!scale) return;
  body.scrollTop += align === 'nearest' && bounds.top >= viewport.top
    ? (bounds.bottom - viewport.bottom) / scale + 6 : (bounds.top - viewport.top) / scale - 6;
}

export function PlaybackOptions({ ref, label, name, onOpen, children }: {
  ref?: RefObject<HTMLDetailsElement | null>; label: string; name?: string; onOpen?(): void; children: ReactNode;
}) {
  const local = useRef<HTMLDetailsElement>(null);
  const target = ref ?? local;
  useLayoutEffect(() => {
    const panel = target.current;
    const body = panel?.closest('.anchored-popover-body');
    if (!panel || !body) return;
    // Providers add their controls asynchronously below the last visible row.
    return observePanelSize(() => {
      if (!panel.open) return;
      const item = panel.offsetHeight <= body.clientHeight ? panel : panel.querySelector('.choice-menu');
      item?.scrollIntoView({ block: 'nearest' });
    }, panel);
  }, [target]);
  return <details ref={target} className="audio-options" name={name} onToggle={event => {
    const section = event.currentTarget;
    if (!section.open) return;
    onOpen?.();
    revealPlayerSection(section);
  }}>
    <summary>{label}<Icon name="down" size={16} /></summary>
    {children}
  </details>;
}

type Opening = { touch: boolean; fromEnd: boolean };

export function choiceSummary<T extends Value>(choices: readonly ChoiceOption<T>[], values: readonly T[]) {
  const selected = choices.filter(item => values.includes(item.value));
  return {
    text: selected.map(item => item.triggerLabel ?? item.label).join(', '),
    count: selected.length > 1 ? selected.length + '/' + choices.length : undefined,
  };
}

function Menu<T extends Value>(props: MenuProps<T> & Selection<T>) {
  const TriggerIcon = props.inlineLabel ? PlayerIcon : Icon;
  const { label, hideLabel, triggerIcon, placeholder, className, choices, disabled } = props;
  const t = useMessages(), id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const [opening, setOpening] = useState<Opening>();
  const pointer = useRef('');
  const { text: summary, count } = choiceSummary(choices, props.multiple ? props.value : props.value === undefined ? [] : [props.value]);
  const custom = props.multiple && props.renderPanel;
  const dismiss = () => setOpening(undefined);
  const unavailable = disabled || !choices.some(item => !item.disabled);
  useLayoutEffect(() => { if (unavailable) setOpening(undefined); }, [unavailable]);
  function show(touch: boolean, fromEnd = false) {
    if (!unavailable) setOpening({ touch, fromEnd });
  }
  return <div className={'choice-menu' + (className ? ' ' + className : '')}>
    {props.shortLabel && !hideLabel && <span aria-hidden="true">{props.shortLabel}</span>}
    <span className={hideLabel || props.shortLabel ? 'sr-only' : undefined} id={id + '-label'}>{label}</span>
    <button ref={trigger} type="button" className="choice-trigger" aria-haspopup={custom || props.searchKeywords ? 'dialog' : 'listbox'} aria-expanded={!!opening}
      aria-description={props.description} title={hideLabel && (triggerIcon || props.iconOnly) ? [label, summary].filter(Boolean).join(' · ') : undefined}
      aria-controls={opening && !custom ? props.searchKeywords ? id + '-dialog' : id : undefined} aria-labelledby={id + '-label ' + id + '-value'}
      aria-disabled={unavailable || undefined} tabIndex={unavailable ? -1 : 0} disabled={!choices.length}
      onPointerDown={event => { pointer.current = event.pointerType; }}
      onClick={event => show(event.detail > 0 && (pointer.current === 'touch' || pointer.current === 'pen'))}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); show(false, event.key === 'ArrowUp');
        }
      }}>
      {triggerIcon && <TriggerIcon name={triggerIcon} size={15} />}
      {!props.multiple && props.value !== undefined && props.renderIcon?.(props.value)}
      {props.inlineLabel && <span className="choice-kind" aria-hidden="true">{props.inlineLabel}</span>}
      {props.multiple && count && <bdi dir="ltr" className="choice-count" aria-hidden="true">{count}</bdi>}
      <span id={id + '-value'} className={props.iconOnly ? 'sr-only' : undefined} dir="auto">
        {summary || placeholder || t('common:choose')}{props.valueSuffix}
      </span>
      <Icon name={props.inlineLabel ? 'chevron-right' : 'down'} size={16} />
    </button>
    {opening && !unavailable && (props.multiple && custom
      ? custom({ trigger, onClose: dismiss, onApply: props.onChange })
      : <ChoicePanel id={id} source={props} trigger={trigger} opening={opening} dismiss={dismiss} />)}
  </div>;
}

function usePanelPlacement(dialog: RefObject<HTMLDialogElement | null>, trigger: RefObject<HTMLButtonElement | null>, touch: boolean, searchable: boolean) {
  useLayoutEffect(() => {
    const node = dialog.current!, button = trigger.current!;
    const win = button.ownerDocument.defaultView!, viewport = win.visualViewport;
    const stage = button.closest<HTMLElement>('.stage, .native-stage');
    const drawer = button.closest<HTMLElement>('.player-drawer');
    if (stage && (drawer || button.closest('.controls'))) {
      node.dataset.player = drawer ? 'submenu' : 'speed';
      node.dataset.sheet = 'false';
      return anchorPanel(node, button, { player: stage, width: drawer ? (drawer.dataset.menu === 'quality' ? 248 : 328) : 172,
        height: 368, minAnchoredHeight: searchable ? 144 : undefined });
    }
    function place() {
      const rect = button.getBoundingClientRect();
      const width = viewport?.width ?? win.innerWidth, height = visibleHeight(win);
      const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
      const above = rect.top - y - 12, below = y + height - rect.bottom - 12;
      const inSettings = button.closest('.mm-connect-wizard, .mm-settings-modal');
      const sheet = (!inSettings && (width < breakpoints.medium || touch && width < breakpoints.expanded)) ||
        Math.max(above, below) < 144 || searchable && (rect.top < y || rect.bottom > y + height);
      const centered = sheet && !!inSettings;
      node.dataset.sheet = String(sheet);
      node.style.width = sheet ? width + 'px' : searchable ? '328px' : 'max-content';
      node.style.maxWidth = (centered ? Math.min(width - 32, 400) : sheet ? width : Math.min(width - 16, Math.max(rect.width, 360))) + 'px';
      node.style.minWidth = sheet ? '0' : Math.min(width - 16, Math.max(rect.width, 192)) + 'px';
      node.style.maxHeight = (sheet ? Math.floor(height * (searchable && height < 300 ? .96 : .8)) : Math.min(348, Math.max(above, below))) + 'px';
      const left = getComputedStyle(button).direction === 'rtl' ? rect.right - node.offsetWidth : rect.left;
      const flip = !sheet && node.offsetHeight > below && above > below;
      node.dataset.side = centered ? 'center' : sheet ? 'sheet' : flip ? 'above' : 'below';
      node.style.left = (centered ? x + (width - node.offsetWidth) / 2 : sheet ? x : Math.max(x + 8, Math.min(left, x + width - node.offsetWidth - 8))) + 'px';
      node.style.top = (centered ? y + (height - node.offsetHeight) / 2 : sheet ? y + height - node.offsetHeight : flip ? rect.top - 4 - node.offsetHeight : rect.bottom + 4) + 'px';
    }
    const release = observePanelSize(place, node, button);
    const scroll = (e: Event) => { if (!(e.target instanceof Node && node.contains(e.target))) place(); };
    win.addEventListener('resize', place);
    win.addEventListener('scroll', scroll, true);
    win.addEventListener('host-insets-changed', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    place();
    return () => {
      release();
      win.removeEventListener('resize', place);
      win.removeEventListener('scroll', scroll, true);
      win.removeEventListener('host-insets-changed', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
  }, [dialog, trigger, touch, searchable]);
}

function foldChoice(text: string) {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function ChoicePanel<T extends Value>({ source, id, trigger, opening, dismiss }: {
  source: MenuProps<T> & Selection<T>; id: string; trigger: RefObject<HTMLButtonElement | null>;
  opening: Opening; dismiss(): void;
}) {
  const t = useMessages(), dialog = useRef<HTMLDialogElement>(null), list = useRef<HTMLDivElement>(null);
  const { label, choices, searchKeywords, panelHint } = source;
  const searchable = !!searchKeywords;
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const terms = foldChoice(query).trim().split(/\s+/).filter(Boolean);
  const results = terms.length && searchKeywords ? choices.filter(item => {
    const text = foldChoice([item.label, item.subtitle, searchKeywords(item)].join(' '));
    // A track number starting with 2 should not match recording 12.
    return terms.every(term => /^\d+$/.test(term)
      ? text.match(/\d+/g)?.some(number => number.startsWith(term)) : text.includes(term));
  }) : choices;
  const [draft, setDraft] = useState<readonly T[]>(() => source.multiple ? source.value : []);
  const search = useRef({ text: '', time: 0 });
  const enabled = results.filter(item => !item.disabled);
  const selected = (value: T) => source.multiple ? draft.includes(value) : source.value === value;
  const [active, focus] = useState(() => enabled.find(item => selected(item.value))?.value
    ?? (opening.fromEnd ? enabled.at(-1) : enabled[0])!.value);
  const current = enabled.some(item => item.value === active) ? active : enabled[0]?.value;
  // showModal would otherwise focus the filter and summon the keyboard on a tap.
  useLayoutEffect(() => {
    if (!searchKeywords) return;
    const row = list.current?.querySelector('button[tabindex="0"]');
    row?.setAttribute('autofocus', '');
    return () => row?.removeAttribute('autofocus');
  }, []);
  useModal(dialog, trigger, true, 'selection');
  usePanelPlacement(dialog, trigger, opening.touch, searchable);
  useLayoutEffect(() => {
    if (searchable) return observeScrollEdges(list.current!);
  }, [searchable, query]);
  // Show the surrounding choices on entry and rotation. Arrow keys then move one row at a time.
  useLayoutEffect(() => {
    const pane = list.current!;
    return centerOnResize(pane, () => pane.querySelector('button[tabindex="0"]'));
  }, []);
  useLayoutEffect(() => {
    const pane = list.current;
    const row = pane?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
    if (pane && field.current?.parentElement?.contains(document.activeElement)) {
      if (!query && row) centerScrollItem(pane, row);
      else pane.scrollTop = 0;
      return;
    }
    if (row?.matches(':focus:hover')) return;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current, query]);

  function clearSearch() {
    setQuery('');
    field.current?.focus({ preventScroll: true });
  }

  function choose(value: T) {
    if (!source.multiple) { dismiss(); source.onChange(value); return; }
    focus(value);
    setDraft(values => values.includes(value) ? values.filter(v => v !== value) : [...values, value]);
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (!enabled.length || event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
      searchKeywords && event.key === '/') return;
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

  let lastGroup: string | undefined;

  return <dialog onToggle={event => event.stopPropagation()} ref={dialog} className="choice-panel" aria-modal="true" aria-label={label}
    id={id + '-dialog'} data-searchable={searchable || undefined} aria-description={panelHint}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); dismiss();
      } else if (field.current && !event.altKey && !event.shiftKey && ((event.ctrlKey || event.metaKey)
        ? event.key.toLowerCase() === 'k' : event.key === '/' && event.target !== field.current)) {
        event.preventDefault(); event.stopPropagation();
        field.current.focus({ preventScroll: true });
        field.current.select();
      }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dismiss();
    }}>
    <div className="choice-handle" data-handle="" aria-hidden="true" />
    <div className="choice-heading" data-handle="">
      <span>{label}</span>{panelHint && <bdi title={panelHint}>{panelHint}</bdi>}
    </div>
    {searchKeywords && <div className="choice-search">
      <Icon name="search" size={17} />
      <SearchField ref={field} type="search" dir="auto" label={t('library:search')} aria-controls={id}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        value={query} clear={clearSearch} onChange={event => setQuery(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            !['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const rows = list.current?.querySelectorAll<HTMLButtonElement>('button:enabled');
          if (!rows?.length) return;
          if (event.key === 'Enter' && terms.length && rows.length === 1) choose(enabled[0]!.value);
          else rows[event.key === 'ArrowUp' ? rows.length - 1 : 0]?.focus();
        }} />
    </div>}
    {!results.length && <p className="choice-empty" role="status">{t('home:noResults')}</p>}
    <div ref={list} id={id} role="listbox" aria-multiselectable={source.multiple || undefined} data-scroll=""
      aria-label={label} className="choice-list" onKeyDown={move} onPointerMove={followMenuPointer}
      onScroll={event => { event.currentTarget.dataset.scrolled = String(event.currentTarget.scrollTop > 0); }}>
      {results.map((item, idx) => {
        const showGroup = item.group && item.group !== lastGroup;
        if (item.group) lastGroup = item.group;
        return <Fragment key={String(item.value)}>
          {item.dividerBefore && idx > 0 && !showGroup && <div className="choice-divider" role="separator" aria-hidden="true" />}
          {showGroup && <div className="choice-group-label" role="presentation">{item.group}</div>}
          <button type="button" role="option" tabIndex={current === item.value ? 0 : -1}
            onFocus={() => focus(item.value)}
            aria-selected={selected(item.value)} disabled={item.disabled} aria-disabled={item.disabled || undefined}
            data-danger={item.danger || undefined} aria-description={item.badge}
            onClick={() => choose(item.value)}>
            <span className="choice-option-lead">
              {item.badge && <bdi dir="ltr" className="source-number" aria-hidden="true">{item.badge}</bdi>}
              {item.icon && <Icon name={item.icon} size={16} />}
              {source.renderIcon?.(item.value)}
              <span className="choice-option-main">
                <span dir="auto">{item.label}</span>
                {item.subtitle && <small className="choice-option-sub" dir="auto">{item.subtitle}</small>}
              </span>
            </span>
            {selected(item.value) && <Icon name="check" size={16} />}
          </button>
        </Fragment>;
      })}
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

export type MenuAction = { icon: IconName; label: string; run?: () => void; narrow?: boolean; danger?: boolean };

export function MoreActions({ title, actions, className, disabled }: {
  title: string; actions: MenuAction[]; className?: string; disabled?: boolean;
}) {
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <IconButton ref={trigger} label={t('home:moreActions', { name: title })} icon="more" disabled={disabled}
      className={className} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} />
    {open && <AnchoredPopover title={title} className="more-actions" align="end" trigger={trigger} onClose={() => setOpen(false)}>
      {actions.map(({ icon, label, narrow, danger, run }) => run &&
        <button type="button" key={icon} className="anchored-popover-item" data-narrow={narrow}
          data-danger={danger} disabled={disabled} onClick={() => { setOpen(false); run(); }}>
          <Icon name={icon} size={18} />{label}
        </button>)}
    </AnchoredPopover>}
  </>;
}

export function AnchoredPopover({ title, subtitle, header, headerAction, footer, hideHeader, trigger, anchor, point, align = 'start', width = 320, maxHeight = 440, sheetOnCompact = true, centerCompact, choiceGrid, className = '', visible = true, menuFocus, onClose, children }: {
  title: string;
  subtitle?: string;
  header?: ReactNode;
  headerAction?: ReactNode;
  footer?: ReactNode;
  point?: { x: number; y: number };
  /** Keep stateful controls mounted while their dialog is closed. */
  visible?: boolean;
  menuFocus?: MenuFocus;
  hideHeader?: boolean;
  trigger: RefObject<HTMLElement | null>;
  anchor?: RefObject<HTMLElement | null>;
  align?: 'start' | 'end';
  width?: number;
  maxHeight?: number;
  sheetOnCompact?: boolean;
  /** A short-only centered panel keeps the regular bottom sheet on tall phones. */
  centerCompact?: boolean | 'short';
  choiceGrid?: boolean;
  className?: string;
  onClose(): void;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pane = body.current;
    if (!visible || !pane) return;
    if (!choiceGrid && !pane.firstElementChild?.matches('.mm-scope-menu')) return;
    return observeMenuScroll(pane);
  }, [visible, choiceGrid]);
  // Let showModal focus the active destination directly, without flashing the first row.
  useLayoutEffect(() => {
    if (!visible) return;
    const current = dialog.current?.querySelector<HTMLElement>('.mm-scope-item[data-active=true], .mm-settings-tab[aria-current=page], .library-drawer [aria-current=page], .anchored-popover-item[aria-current=page], [data-choice-grid] button[aria-pressed=true]:enabled') ??
      dialog.current?.querySelector<HTMLElement>('.library-drawer :is(button:enabled, summary), [data-choice-grid] button:enabled, .mm-scope-menu .mm-scope-item:enabled');
    current?.setAttribute('autofocus', '');
    return () => current?.removeAttribute('autofocus');
  }, [visible, choiceGrid]);
  // A popover can be opened from another modal. Let the most recently opened dialog handle Back.
  useModal(dialog, trigger, visible);
  useLayoutEffect(() => {
    const node = dialog.current;
    const target = (anchor ?? trigger).current;
    if (!visible || !node) return;
    let releaseAnchor: (() => void) | undefined;
    function sync() {
      releaseAnchor?.();
      releaseAnchor = undefined;
      const win = node!.ownerDocument.defaultView!;
      const viewport = win.visualViewport;
      const vw = viewport?.width ?? win.innerWidth;
      const vh = dialogHeight(node!);
      const short = node!.hasAttribute('data-short');
      const centered = centerCompact === true || centerCompact === 'short' && short;
      const compact = centered && vh < compactHeight;
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const sheet = compact || sheetOnCompact && vw < breakpoints.medium;
      node!.dataset.sheet = String(sheet);
      if (sheet || !target) {
        const w = centered ? Math.min(vw - 32, Math.max(336, width)) : vw;
        node!.dataset.side = centered ? 'center' : 'sheet';
        node!.style.width = w + 'px';
        node!.style.left = (x + (vw - w) / 2) + 'px';
        node!.style.maxHeight = compact
          ? `max(0px, ${vh}px - 2 * max(8px, var(--host-top, 0px), var(--host-bottom, 0px), env(safe-area-inset-top), env(safe-area-inset-bottom)))`
          : Math.floor(vh * .8) + 'px';
        node!.style.top = (y + (vh - node!.offsetHeight) / (centered ? 2 : 1)) + 'px';
      } else {
        releaseAnchor = anchorPanel(node!, target, { width, height: maxHeight, align, point });
      }
    }
    const observer = new ResizeObserver(() => {
      if (node.dataset.sheet === 'true') {
        const win = node.ownerDocument.defaultView!;
        const vh = visibleHeight(win);
        const y = win.visualViewport?.offsetTop ?? 0;
        node.style.top = (y + (vh - node.offsetHeight) / (node.dataset.side === 'center' ? 2 : 1)) + 'px';
      }
    });
    observer.observe(node);
    const stop = observeViewport(node.ownerDocument.defaultView!, sync);
    return () => {
      stop();
      releaseAnchor?.();
      observer.disconnect();
    };
  }, [trigger, anchor, point, align, width, maxHeight, sheetOnCompact, centerCompact, visible]);
  useMenuFocus(dialog, visible ? menuFocus : undefined);

  return <dialog onToggle={event => event.stopPropagation()} ref={dialog} aria-modal="true"
    aria-labelledby={hideHeader ? undefined : id} aria-label={hideHeader ? title : undefined}
    aria-describedby={!hideHeader && !header && subtitle ? id + '-subtitle' : undefined}
    className={'anchored-popover' + (className ? ' ' + className : '')}
    data-occludes-page="true"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={event => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); onClose();
      }
      moveMenuFocus(event);
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
    }}>
    <div className="choice-handle" data-handle="" aria-hidden="true" />
    {!hideHeader && <header className="anchored-popover-head" id={header ? id : undefined} data-handle="">
      {header ?? (subtitle ? <div className="mm-scope-item-text">
        <span id={id}>{title}</span>
        <bdi className="mm-scope-item-sub" id={id + '-subtitle'} title={subtitle}>{subtitle}</bdi>
      </div> : <span id={id}>{title}</span>)}{headerAction}
    </header>}
    <div ref={body} className="anchored-popover-body" data-scroll="" data-choice-grid={choiceGrid || undefined}
      onKeyDown={choiceGrid ? moveInGrid : undefined} onPointerMove={followMenuPointer}>{children}</div>
    {footer && <footer>{footer}</footer>}
  </dialog>;
}

export { SettingSwitch } from './setting-switch';
