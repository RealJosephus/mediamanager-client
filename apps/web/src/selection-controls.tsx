import { visibleHeight } from './window-appearance';
import { breakpoints, type IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import {
  Fragment, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject,
} from 'react';
import { anchorPanel, observePanelSize } from './anchored-panel';
import { Icon } from './icon';
import { useModal, usePullDown } from './modal';

type Value = string | number;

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
  description?: string;
  hideLabel?: boolean;
  inlineLabel?: string;
  triggerIcon?: IconName;
  placeholder?: string;
  /** Three columns of short, ungrouped choices. */
  compactGrid?: boolean;
  className?: string;
  choices: readonly ChoiceOption<T>[];
  disabled?: boolean;
}
type Selection<T extends Value> =
  | { multiple?: false; value: T | undefined; onChange(value: T): void }
  | { multiple: true; value: readonly T[]; onChange(values: T[]): void };

export function rangeFillStyle(value: number, min = 0, max = 100): CSSProperties {
  const span = max - min;
  const pct = span > 0 && Number.isFinite(value) ? Math.min(100, Math.max(0, ((value - min) / span) * 100)) : 0;
  return { '--range-pct': `${pct.toFixed(2)}%` } as CSSProperties;
}

export function ChoiceMenu<T extends Value>(props: MenuProps<T> & { value: T | undefined; onChange(next: T): void }) {
  return <Menu<T> {...props} multiple={false} />;
}

export function MultiChoiceMenu<T extends Value>(props: MenuProps<T> & { value: readonly T[]; onChange(next: T[]): void }) {
  return <Menu<T> {...props} multiple />;
}

type Opening = { touch: boolean; fromEnd: boolean };

function Menu<T extends Value>(props: MenuProps<T> & Selection<T>) {
  const { label, hideLabel, triggerIcon, placeholder, className, choices, disabled } = props;
  const t = useMessages(), id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const [opening, setOpening] = useState<Opening>();
  const pointer = useRef('');
  const summary = choices.filter(item => props.multiple ? props.value.includes(item.value) : props.value === item.value)
    .map(item => item.triggerLabel ?? item.label).join(', ');
  const unavailable = disabled || !choices.some(item => !item.disabled);
  useLayoutEffect(() => { if (unavailable) setOpening(undefined); }, [unavailable]);
  function show(touch: boolean, fromEnd = false) {
    if (!unavailable) setOpening({ touch, fromEnd });
  }
  return <div className={'choice-menu' + (className ? ' ' + className : '')}>
    {props.shortLabel && !hideLabel && <span aria-hidden="true">{props.shortLabel}</span>}
    <span className={hideLabel || props.shortLabel ? 'sr-only' : undefined} id={id + '-label'}>{label}</span>
    <button ref={trigger} type="button" className="choice-trigger" aria-haspopup="listbox" aria-expanded={!!opening}
      aria-description={props.description} title={hideLabel && triggerIcon ? [label, summary].filter(Boolean).join(' · ') : undefined}
      aria-controls={opening ? id : undefined} aria-labelledby={id + '-label ' + id + '-value'}
      aria-disabled={unavailable || undefined} tabIndex={unavailable ? -1 : 0} disabled={!choices.length}
      onPointerDown={event => { pointer.current = event.pointerType; }}
      onClick={event => show(event.detail > 0 && (pointer.current === 'touch' || pointer.current === 'pen'))}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); show(false, event.key === 'ArrowUp');
        }
      }}>
      {triggerIcon && <Icon name={triggerIcon} size={15} />}
      {props.inlineLabel && <span className="choice-kind" aria-hidden="true">{props.inlineLabel}</span>}
      <span id={id + '-value'} dir="auto">{summary || placeholder || t('common:choose')}</span>
      <Icon name={props.inlineLabel ? 'chevron-right' : 'down'} size={16} />
    </button>
    {opening && !unavailable && <ChoicePanel id={id} source={props} trigger={trigger} opening={opening}
      dismiss={() => setOpening(undefined)} />}
  </div>;
}

function usePanelPlacement(dialog: RefObject<HTMLDialogElement | null>, trigger: RefObject<HTMLButtonElement | null>, touch: boolean) {
  useLayoutEffect(() => {
    const node = dialog.current!, button = trigger.current!;
    const win = button.ownerDocument.defaultView!, viewport = win.visualViewport;
    const player = button.closest('.player-drawer, .controls');
    node.toggleAttribute('data-player', !!player);
    let lastSize = '';
    function place() {
      const rect = button.getBoundingClientRect();
      const width = viewport?.width ?? win.innerWidth, height = visibleHeight(win);
      const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
      // On a rotated phone leave the picture visible beside the active list.
      if (player && (touch || win.matchMedia('(pointer: coarse)').matches) &&
          width >= 480 && height <= 540 && width > height) {
        const panelWidth = Math.min(380, Math.max(272, Math.round(width * .44)));
        node.dataset.sheet = 'false';
        node.dataset.side = 'end';
        node.style.width = node.style.maxWidth = panelWidth + 'px';
        node.style.minWidth = '0';
        node.style.maxHeight = height + 'px';
        node.style.left = (getComputedStyle(button).direction === 'rtl' ? x : x + width - panelWidth) + 'px';
        node.style.top = y + 'px';
        return;
      }
      const above = rect.top - y - 12, below = y + height - rect.bottom - 12;
      const sheet = width < breakpoints.medium || (touch && width < breakpoints.expanded) || Math.max(above, below) < 144;
      const grid = node.hasAttribute('data-grid');
      node.dataset.sheet = String(sheet);
      node.style.width = sheet ? width + 'px' : 'max-content';
      node.style.maxWidth = (sheet ? width : Math.min(width - 16, Math.max(rect.width, 360))) + 'px';
      node.style.minWidth = sheet ? '0' : Math.min(width - 16, Math.max(rect.width, grid ? 264 : 192)) + 'px';
      let sheetHeight = height * .8;
      if (player && sheet) {
        // Prefer the lower letterbox for a wide movie in portrait fullscreen.
        // Keep the five rows of speeds reachable above the phone's bottom inset.
        const stage = player.closest<HTMLElement>('[data-immersive=true]');
        const aspect = Number(stage?.style.getPropertyValue('--video-aspect'));
        const minimum = grid ? 304 + parseFloat(getComputedStyle(node).paddingBottom) : 272;
        const space = aspect > 1 ? (height - width / aspect) / 2 - 8 : Math.max(344, height / 2);
        sheetHeight = Math.min(sheetHeight, Math.max(minimum, space));
      }
      node.style.maxHeight = (sheet ? Math.floor(sheetHeight) : Math.min(348, Math.max(above, below))) + 'px';
      const left = getComputedStyle(button).direction === 'rtl' ? rect.right - node.offsetWidth : rect.left;
      const flip = !sheet && node.offsetHeight > below && above > below;
      node.dataset.side = sheet ? 'sheet' : flip ? 'above' : 'below';
      node.style.left = (sheet ? x : Math.max(x + 8, Math.min(left, x + width - node.offsetWidth - 8))) + 'px';
      node.style.top = (sheet ? y + height - node.offsetHeight : flip ? rect.top - 4 - node.offsetHeight : rect.bottom + 4) + 'px';
    }
    function resize() {
      place();
      const size = node.clientWidth + 'x' + node.clientHeight;
      if (player && size !== lastSize) {
        lastSize = size;
        node.querySelector('[role=option][tabindex="0"]')?.scrollIntoView({ block: 'nearest' });
      }
    }
    const release = observePanelSize(resize, node, button);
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
  }, [dialog, trigger, touch]);
}

function ChoicePanel<T extends Value>({ source, id, trigger, opening, dismiss }: {
  source: MenuProps<T> & Selection<T>; id: string; trigger: RefObject<HTMLButtonElement | null>;
  opening: Opening; dismiss(): void;
}) {
  const t = useMessages(), dialog = useRef<HTMLDialogElement>(null), list = useRef<HTMLDivElement>(null);
  const { label, choices, compactGrid } = source;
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
    const columns = compactGrid ? 3 : 1;
    let next: number | undefined;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = enabled.length - 1; break;
      case 'ArrowDown': next = index + columns < enabled.length ? index + columns : index % columns; break;
      case 'ArrowUp': next = index >= columns ? index - columns
        : index + Math.floor((enabled.length - index - 1) / columns) * columns; break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        if (!compactGrid) return;
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
        next = (index + enabled.length + ((event.key === 'ArrowRight') !== rtl ? 1 : -1)) % enabled.length;
        break;
      }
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

  return <dialog onToggle={event => event.stopPropagation()} ref={dialog} className="choice-panel" data-grid={compactGrid || undefined} aria-modal="true" aria-label={label} {...drag}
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
    <div className="choice-heading" data-handle=""><span>{label}</span></div>
    <div ref={list} id={id} role="listbox" aria-multiselectable={source.multiple || undefined} data-scroll=""
      aria-label={label} className="choice-list" onKeyDown={move}
      onScroll={event => { event.currentTarget.dataset.scrolled = String(event.currentTarget.scrollTop > 0); }}>
      {choices.map((item, idx) => {
        const showGroup = item.group && item.group !== lastGroup;
        if (item.group) lastGroup = item.group;
        return <Fragment key={String(item.value)}>
          {item.dividerBefore && idx > 0 && !showGroup && <div className="choice-divider" role="separator" aria-hidden="true" />}
          {showGroup && <div className="choice-group-label" role="presentation">{item.group}</div>}
          <button type="button" role="option" tabIndex={current === item.value ? 0 : -1}
            onFocus={() => { if (document.documentElement.hasAttribute('data-gamepad')) focus(item.value); }}
            aria-selected={selected(item.value)} disabled={item.disabled} aria-disabled={item.disabled || undefined}
            data-danger={item.danger || undefined} aria-description={item.badge}
            onClick={() => choose(item.value)}>
            <span className="choice-option-lead">
              {item.badge && <bdi dir="ltr" className="source-number" aria-hidden="true">{item.badge}</bdi>}
              {item.icon && <Icon name={item.icon} size={16} />}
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

export function AnchoredPopover({ title, hideHeader, trigger, align = 'start', width = 320, maxHeight = 440, sheetOnCompact = true, className = '', visible = true, onClose, children }: {
  title: string;
  /** Keep stateful controls mounted while their dialog is closed. */
  visible?: boolean;
  hideHeader?: boolean;
  trigger: RefObject<HTMLElement | null>;
  align?: 'start' | 'end';
  width?: number;
  maxHeight?: number;
  sheetOnCompact?: boolean;
  className?: string;
  onClose(): void;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = usePullDown(onClose);
  // A popover can be opened from another modal. Let the most recently opened dialog handle Back.
  useModal(dialog, trigger, visible);
  useLayoutEffect(() => {
    const node = dialog.current;
    const anchor = trigger.current;
    if (!visible || !node) return;
    let releaseAnchor: (() => void) | undefined;
    function sync() {
      releaseAnchor?.();
      releaseAnchor = undefined;
      const win = node!.ownerDocument.defaultView!;
      const viewport = win.visualViewport;
      const vw = viewport?.width ?? win.innerWidth;
      const vh = visibleHeight(win);
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const sheet = sheetOnCompact && vw < breakpoints.medium;
      node!.dataset.sheet = String(sheet);
      if (sheet || !anchor) {
        node!.dataset.side = 'sheet';
        node!.style.left = x + 'px';
        node!.style.width = vw + 'px';
        node!.style.maxHeight = Math.floor(vh * 0.8) + 'px';
        node!.style.top = (y + vh - node!.offsetHeight) + 'px';
      } else {
        releaseAnchor = anchorPanel(node!, anchor, { width, height: maxHeight, align });
      }
    }
    const observer = new ResizeObserver(() => {
      if (node.dataset.sheet === 'true') {
        const win = node.ownerDocument.defaultView!;
        const vh = visibleHeight(win);
        const y = win.visualViewport?.offsetTop ?? 0;
        node.style.top = (y + vh - node.offsetHeight) + 'px';
      }
    });
    observer.observe(node);
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('host-insets-changed', sync);
    window.visualViewport?.addEventListener('resize', sync);
    return () => {
      releaseAnchor?.();
      observer.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('host-insets-changed', sync);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, [trigger, align, width, maxHeight, sheetOnCompact, visible]);

  return <dialog onToggle={event => event.stopPropagation()} ref={dialog} aria-modal="true"
    aria-labelledby={hideHeader ? undefined : id} aria-label={hideHeader ? title : undefined}
    className={'anchored-popover' + (className ? ' ' + className : '')}
    data-occludes-page="true" {...drag}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); onClose();
      }
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
          !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) ||
          !(event.target instanceof HTMLElement) || !event.target.matches('button.mm-scope-item, button.anchored-popover-item, button.mm-settings-tab')) return;
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        'button:is(.mm-scope-item,.anchored-popover-item,.mm-settings-tab):enabled')];
      const index = buttons.findIndex(button => button === event.target);
      if (index < 0) return;
      event.preventDefault(); event.stopPropagation();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
        (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
    }}>
    <div className="choice-handle" data-handle="" aria-hidden="true" />
    {!hideHeader && <header className="anchored-popover-head" data-handle=""><span id={id}>{title}</span></header>}
    <div className="anchored-popover-body" data-scroll="">{children}</div>
  </dialog>;
}

export function SettingSwitch({ label, checked, disabled, onChange, description, badge }: {
  badge?: string;
  label: string; description?: string; checked: boolean; disabled?: boolean; onChange(value: boolean): void;
}) {
  const id = useId();
  return <button type="button" className="setting-switch" role="switch" aria-checked={checked} aria-labelledby={id}
    aria-describedby={description ? id + '-description' : undefined} disabled={disabled} aria-disabled={disabled || undefined}
    onClick={() => { if (!disabled) onChange(!checked); }}>
    <span>{badge && <><bdi className="source-number" dir="ltr">{badge}</bdi>{' '}</>}<span id={id}>{label}</span>{description && <small id={id + '-description'}>{description}</small>}</span>
    <span className="switch-track" aria-hidden="true" />
  </button>;
}
