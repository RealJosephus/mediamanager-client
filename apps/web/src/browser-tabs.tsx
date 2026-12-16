import type { IconName } from '@mediamanager/design-tokens';
import { message as t } from '@mediamanager/i18n';
import type { WorkspaceAction, WorkspaceChrome, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Icon } from './icon';
import { AnchoredPopover } from './selection-controls';
import type { Execute } from './workspace-chrome';

type Tab = NonNullable<WorkspaceChrome['tabs']>[number];
type Menu = { id: string; point?: { x: number; y: number } };
type Move = { id: string; target: string; pointer: number; x: number; scroll: number; moved: boolean };

export function BrowserTabs({ chrome, snapshot, run, vertical = false, drafts }: {
  chrome: WorkspaceChrome; snapshot: WorkspaceSnapshot; run: Execute; vertical?: boolean;
  drafts?: ReadonlyMap<string, { value: string }>;
}) {
  const all = chrome.tabs!, labels = chrome.tabMenu, active = snapshot.activeTabId;
  // Keep the search field mounted even if closing a match makes the list short.
  const [searchable] = useState(vertical && all.length >= 6);
  const search = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const details = vertical ? new Map(snapshot.controls?.panel?.rows.map(row => [row.key, row.detail])) : undefined;
  const sites = new Map(snapshot.tabs.filter(row => row.url !== 'about:blank').map(row => [row.tabId, row.url]));
  const tabs = query ? all.filter(tab =>
    [tab.label, sites.get(tab.tabId), drafts?.get(tab.tabId)?.value].some(value => value?.toLocaleLowerCase().includes(query))) : all;
  const reorder = !!labels && !query && tabs.length > 1;
  const list = useRef<HTMLElement | null>(null), trigger = useRef<HTMLButtonElement>(null);
  const [menu, show] = useState<Menu>();
  const menuIndex = tabs.findIndex(tab => tab.tabId === menu?.id);
  const item = tabs[menuIndex], url = item && sites.get(item.tabId);
  const drag = useRef<Move>(undefined);
  const pan = useRef<number>(0);
  const [drop, mark] = useState<{ from: string; to: string }>();
  const skipClick = useRef(false);
  const selected = () => list.current?.querySelector<HTMLButtonElement>('[data-selected=true] > button');
  useLayoutEffect(() => {
    show(undefined);
    const node = list.current!;
    const reveal = () => {
      if (!vertical && node.clientWidth) {
        // Fit whole tabs so a clipped neighbour cannot leave only its close button in view.
        const style = getComputedStyle(node), gap = parseFloat(style.columnGap);
        const min = parseFloat(style.getPropertyValue('--tab-min'));
        const slots = Math.max(1, Math.floor((node.clientWidth + gap) / (min + gap)));
        if (tabs.length > slots) node.style.setProperty('--tab-fit', (node.clientWidth + gap) / slots - gap + 'px');
        else node.style.removeProperty('--tab-fit');
      }
      if (query) node.scrollTop = 0;
      else selected()?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    if (vertical) return;
    const resize = new ResizeObserver(reveal);
    resize.observe(node);
    let distance = 0, lastWheel = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || node.scrollWidth <= node.clientWidth) return;
      event.preventDefault();
      if (event.timeStamp - lastWheel > 180 || distance * event.deltaY < 0) distance = 0;
      lastWheel = event.timeStamp;
      distance += event.deltaMode ? Math.sign(event.deltaY) * 48 : event.deltaY;
      if (Math.abs(distance) < 48 || !node.children[1]) return;
      const step = node.children[1].getBoundingClientRect().left - node.children[0]!.getBoundingClientRect().left;
      node.scrollLeft += Math.sign(distance) * step;
      distance = 0;
    };
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !drag.current?.moved) return;
      event.preventDefault(); event.stopPropagation();
      node.scrollLeft = drag.current.scroll;
      drag.current = undefined;
      mark(undefined);
    };
    node.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', cancel, true);
    return () => {
      cancelAnimationFrame(pan.current);
      resize.disconnect(); node.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', cancel, true);
    };
  }, [active, vertical, tabs.length, query]);

  function clearSearch() {
    setFilter('');
    search.current?.focus();
  }

  function openMenu(tab: Tab, button: HTMLButtonElement, point?: Menu['point']) {
    trigger.current = button;
    button.focus({ preventScroll: true });
    show({ id: tab.tabId, point });
  }
  function move(tab: Tab, targetId: string, button: HTMLButtonElement | null) {
    if (!labels || targetId === tab.tabId) return;
    show(undefined);
    const action = { id: 'moveTab', label: tab.label, payload: { tabId: tab.tabId, targetId } };
    void Promise.resolve(run(action)).then(() => requestAnimationFrame(() => {
      if (!button?.isConnected || document.activeElement !== document.body && document.activeElement !== button) return;
      button.focus({ preventScroll: true });
      button.closest('[data-tab-id]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }));
  }
  function close(tab: Tab) {
    if (tab.close.disabled) return;
    show(undefined);
    const index = tabs.indexOf(tab);
    void Promise.resolve(run(tab.close)).then(() => requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const rows = list.current?.querySelectorAll<HTMLButtonElement>('[data-tab-id] > button:first-child');
      (vertical ? rows?.[index] ?? rows?.[index - 1] ?? search.current : selected())?.focus();
    }));
  }
  function key(event: KeyboardEvent<HTMLButtonElement>, tab: Tab, index: number) {
    if (event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && filter && !menu) {
      event.preventDefault(); event.stopPropagation();
      clearSearch();
      return;
    }
    if (labels && !event.altKey && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation();
      openMenu(tab, event.currentTarget);
      return;
    }
    const forward = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const offset = vertical ? event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      : event.key === 'ArrowRight' ? forward : event.key === 'ArrowLeft' ? -forward : 0;
    if (reorder && offset && event.altKey && (vertical || event.shiftKey)) {
      event.preventDefault(); event.stopPropagation();
      const next = tabs[index + offset];
      if (next && !event.repeat) move(tab, next.tabId, event.currentTarget);
      return;
    }
    if (event.altKey || event.shiftKey) return;
    if (event.key === 'Delete' && !tab.close.disabled) {
      event.preventDefault();
      if (!event.repeat) close(tab);
      return;
    }
    if (!offset && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    if (offset === -1 && index === 0 && search.current) { search.current.focus(); return; }
    const at = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + offset + tabs.length) % tabs.length;
    const next = list.current?.querySelectorAll<HTMLButtonElement>('[data-tab-id] > button:first-child')[at];
    next?.focus();
    if (!vertical) void Promise.resolve(run(tabs[at]!.select)).then(() => requestAnimationFrame(() => {
      // Waking a discarded view gives it a new native ID and replaces the tab button.
      if (!next?.isConnected && document.activeElement === document.body) selected()?.focus();
    }));
  }
  function dragging(event: PointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId || !state.moved && Math.abs(state.x - event.clientX) < 6) return;
    cancelAnimationFrame(pan.current);
    const node = list.current!, box = node.getBoundingClientRect();
    const x = Math.max(box.left + 1, Math.min(event.clientX, box.right - 1));
    const step = x < box.left + 18 ? -9 : x > box.right - 18 ? 9 : 0;
    const update = () => {
      if (drag.current !== state) return;
      const hit = document.elementFromPoint(x, box.top + box.height / 2)?.closest<HTMLElement>('[data-tab-id]');
      const target = hit?.dataset.tabId && node.contains(hit) ? hit.dataset.tabId : state.target;
      if (!state.moved || state.target !== target) mark({ from: state.id, to: target });
      state.moved = skipClick.current = true;
      state.target = target;
      if (step) pan.current = requestAnimationFrame(() => {
        if (drag.current !== state) return;
        const before = node.scrollLeft;
        node.scrollLeft += step;
        if (node.scrollLeft !== before) update();
      });
    };
    update();
  }
  const List = vertical ? 'ul' : 'div', Row = vertical ? 'li' : 'div';
  const from = drop ? tabs.findIndex(tab => tab.tabId === drop.from) : -1;
  const perform = (action: WorkspaceAction, icon: IconName, data?: Record<string, string>) =>
    <button type="button" className="anchored-popover-item" disabled={action.disabled}
      onClick={() => { show(undefined); void run(action, data); }}><Icon name={icon} size={17} />{action.label}</button>;
  return <>
    {searchable && <form className="browser-filter tab-search" role="search" autoComplete="off"
      onSubmit={event => {
        event.preventDefault();
        if (tabs[0] && !tabs[0].select.disabled) void run(tabs[0].select);
      }}>
      <Icon name="search" size={17} />
      <input ref={search} dir={filter ? 'auto' : undefined} spellCheck={false} autoCapitalize="off" enterKeyHint="go"
        aria-label={t('workspace:searchTabs')} placeholder={t('workspace:searchTabs')}
        value={filter} onChange={event => setFilter(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (event.key === 'Escape' && filter) {
            event.preventDefault(); event.stopPropagation(); clearSearch();
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const rows = list.current?.querySelectorAll<HTMLButtonElement>('[data-tab-id] > button:first-child:enabled');
            if (rows?.length) rows[event.key === 'ArrowDown' ? 0 : rows.length - 1]?.focus();
          }
        }} />
      <button type="button" aria-label={t('catalog:clear')} onClick={clearSearch}><Icon name="close" size={16} /></button>
    </form>}
    {searchable && !tabs.length && <p className="tab-empty" role="status">{t('home:noResults')}</p>}
    <List ref={(node: HTMLUListElement | HTMLDivElement | null) => { list.current = node; }}
      className={vertical ? 'space-tab-list' : 'browser-tabs'}
      role={vertical ? undefined : 'tablist'} aria-label={t('workspace:openTabs')}>
      {tabs.map((tab, index) => {
        const current = tab.tabId === active;
        const draft = drafts?.get(tab.tabId)?.value.trim();
        const name = draft || tab.label;
        const detail = draft ? tab.label : details?.get(tab.tabId);
        const more = t('home:moreActions', { name });
        const closeLabel = tab.close.label + ' ' + name;
        return <Row key={tab.tabId} data-state={tab.status} data-selected={current} data-tab-id={tab.tabId}
          data-dragging={drop?.from === tab.tabId || undefined}
          data-drop={drop?.to === tab.tabId && from !== index ? from < index ? 'after' : 'before' : undefined}
          onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(tab); } }}
          onContextMenu={event => {
            if (!labels) return;
            event.preventDefault();
            openMenu(tab, event.currentTarget.querySelector('button')!,
              event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
          }}>
          <button type="button" title={[name, tab.statusLabel].filter(Boolean).join(' · ')}
            role={vertical ? undefined : 'tab'} aria-description={tab.statusLabel} disabled={tab.select.disabled}
            aria-selected={vertical ? undefined : current} aria-current={vertical && current || undefined}
            aria-keyshortcuts={reorder ? vertical ? 'Alt+ArrowUp Alt+ArrowDown' :
              'Alt+Shift+ArrowLeft Alt+Shift+ArrowRight' : undefined}
            tabIndex={vertical || current ? 0 : -1} onKeyDown={event => key(event, tab, index)}
            onPointerDown={event => {
              skipClick.current = false;
              if (vertical || !reorder || event.button || !event.isPrimary || event.pointerType === 'touch') return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { id: tab.tabId, pointer: event.pointerId, x: event.clientX,
                scroll: list.current!.scrollLeft, moved: false, target: tab.tabId };
            }}
            onPointerMove={dragging}
            onPointerUp={event => {
              const state = drag.current;
              if (state?.moved && state.pointer === event.pointerId) move(tab, state.target, event.currentTarget);
            }}
            onLostPointerCapture={() => { drag.current = undefined; mark(undefined); }}
            onClick={event => { if (!skipClick.current || !event.detail) void run(tab.select); }}>
            {draft ? <Icon name="edit" size={16} /> :
              tab.tabId === chrome.preferences?.settingsId ? <Icon name="settings" size={16} /> :
              tab.status === 'sleeping' ? <Icon name="moon" size={15} /> :
              tab.status === 'crashed' ? <Icon name="warning" size={15} /> :
              tab.status === 'loading' ? <span className="tab-loading" aria-hidden="true" /> :
              <Icon name={sites.has(tab.tabId) ? 'globe' : 'tabs'} size={16} />}
            <span className="tab-label"><bdi>{name}</bdi>{detail && <small><bdi>{detail}</bdi></small>}</span>
          </button>
          {vertical && labels && <button className="tab-more" type="button" aria-label={more} title={more}
            aria-haspopup="dialog" aria-expanded={menu?.id === tab.tabId}
            onClick={event => openMenu(tab, event.currentTarget)}><Icon name="more" size={18} /></button>}
          {!tab.close.disabled && <button type="button" className="space-action" data-symbol="close" title={closeLabel}
            aria-label={closeLabel} onClick={() => close(tab)}><Icon name="close" size={18} /></button>}
        </Row>;
      })}
    </List>
    {menu && labels && item && <AnchoredPopover trigger={trigger} title={drafts?.get(item.tabId)?.value.trim() || item.label} point={menu.point} width={252}
      sheetOnCompact={vertical} className="tab-actions" hideHeader={!vertical} onClose={() => show(undefined)}>
      {chrome.newTab && perform(chrome.newTab, 'plus', { after: item.tabId })}
      {url && perform({ id: 'duplicateTab', label: labels.duplicate, payload: { tabId: item.tabId } }, 'tabs')}
      {url && chrome.linkMenu && perform({ id: 'copy', label: chrome.linkMenu.copy, copyAddress: url }, 'copy')}
      {reorder && <>
        <hr />
        {([-1, 1] as const).map(offset => {
          const target = tabs[menuIndex + offset];
          return <button key={offset} className="anchored-popover-item" type="button" disabled={!target}
            onClick={() => { if (target) move(item, target.tabId, trigger.current); }}>
            <Icon name={vertical ? offset < 0 ? 'up' : 'down' : offset < 0 ? 'back' : 'forward'} size={17} />
            {vertical ? t(offset < 0 ? 'workspace:moveUp' : 'workspace:moveDown') : offset < 0 ? labels.earlier : labels.later}
          </button>;
        })}
      </>}
      {(!item.close.disabled || chrome.reopenTab && !chrome.reopenTab.disabled) && <hr />}
      {!item.close.disabled && <button className="anchored-popover-item" type="button" onClick={() => close(item)}>
        <Icon name="close" size={17} />{item.close.label}
      </button>}
      {chrome.reopenTab && !chrome.reopenTab.disabled && perform(chrome.reopenTab, 'reopen')}
    </AnchoredPopover>}
  </>;
}
